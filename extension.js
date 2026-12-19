// Data Plotter — extension side. It only moves files and settings around;
// parsing, plotting and the Options dialog all live in media/plot.js.
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');

const VIEW = 'dataPlotter.plot';
const SAVE_FILE = path.join('.vscode', 'data-plotter.json');
const panels = new Set();

const theme = () => vscode.workspace.getConfiguration('dataPlotter').get('theme', 'light');

function activate(context) {
    const media = vscode.Uri.file(path.join(context.extensionPath, 'media'));
    context.subscriptions.push(
        vscode.commands.registerCommand('dataPlotter.plot', (uri) => {
            const target = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
            if (!target) {
                return vscode.window.showWarningMessage('Open or select a CSV file to plot.');
            }
            // Open it the way a click on the file does, so the plot can be split and moved like any editor.
            // That only works for the file types the plot view is registered for; anything else gets a plain panel.
            if (/\.(csv|tsv|dat|txt|xvg)$/i.test(target.fsPath)) {
                return vscode.commands.executeCommand('vscode.openWith', target, VIEW).then(undefined, () => openPlot(target, media));
            }
            openPlot(target, media);
        }),
        vscode.commands.registerCommand('dataPlotter.toggleDefault', toggleDefaultEditor),
        vscode.window.registerCustomEditorProvider(
            VIEW,
            {
                openCustomDocument: (uri) => ({ uri, dispose() {} }),
                resolveCustomEditor: (doc, panel) => {
                    openPlot(doc.uri, media, panel);
                    // A single click opens files in a "preview" tab that the next click reuses. Keep this one, so the plot stays open.
                    setTimeout(() => panel.active && vscode.commands.executeCommand('workbench.action.keepEditor'), 150);
                }
            },
            { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: true } // several: Split Right works
        ),
        vscode.workspace.onDidChangeConfiguration((e) => {
            if (e.affectsConfiguration('dataPlotter.theme')) {
                panels.forEach((p) => p.webview.postMessage({ type: 'theme', theme: theme() }));
            }
        })
    );
}

/** Make the plot the default editor for CSV/TSV files, or undo that. */
async function toggleDefaultEditor() {
    const config = vscode.workspace.getConfiguration('workbench');
    const assoc = { ...(config.get('editorAssociations') || {}) };
    const patterns = ['*.csv', '*.tsv'];
    const on = patterns.every((p) => assoc[p] === VIEW);
    patterns.forEach((p) => (on ? delete assoc[p] : (assoc[p] = VIEW)));
    await config.update('editorAssociations', assoc, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(
        on ? 'CSV files open in the text editor again.' : 'CSV files now open as a plot. "Reopen Editor With…" shows the text.'
    );
}

/** Where plot options for `file` are saved: `.vscode/data-plotter.json` of its workspace folder. */
function saveFileFor(file) {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file)) || (vscode.workspace.workspaceFolders || [])[0];
    return folder ? path.join(folder.uri.fsPath, SAVE_FILE) : undefined;
}
/** Key of a file inside that JSON: its path relative to the workspace folder, so two files with the same name in different folders stay apart. */
function saveKeyFor(file) {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
    return (folder ? path.relative(folder.uri.fsPath, file) : file).split(path.sep).join('/');
}
function readSaved(file) {
    try {
        return JSON.parse(fs.readFileSync(saveFileFor(file), 'utf8'));
    } catch {
        return {};
    }
}

/** Presets live in one plain file in the user's home folder: the same for every workspace, and readable by other tools. */
const PRESETS = path.join(os.homedir(), '.data-plotter', 'presets.json');
function getPresets() {
    try {
        return JSON.parse(fs.readFileSync(PRESETS, 'utf8'));
    } catch {
        return {};
    }
}
async function setPresets(all) {
    await fs.promises.mkdir(path.dirname(PRESETS), { recursive: true });
    await fs.promises.writeFile(PRESETS, JSON.stringify(all, null, 2));
    panels.forEach((p) => p.webview.postMessage({ type: 'presets', presets: all }));
}
/**
 * The list of presets. To load: choose one, or delete one with its bin. To save: choose one to replace it,
 * or type a new name. Resolves to the name, or undefined when closed.
 */
function pickPreset(saving) {
    return new Promise((resolve) => {
        const pick = vscode.window.createQuickPick();
        const bin = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Delete this preset' };
        const fill = () => {
            const names = Object.keys(getPresets()).sort((a, b) => a.localeCompare(b));
            const typed = pick.value.trim();
            pick.items = [
                ...(saving && typed && !names.includes(typed) ? [{ label: typed, description: 'new preset' }] : []),
                ...names.map((label) => ({
                    label,
                    description: saving ? 'replace' : label === 'Default' ? 'new files start from this' : '',
                    buttons: saving ? [] : [bin]
                }))
            ];
            pick.placeholder = saving
                ? 'Type a name for a new preset' + (names.length ? ', or choose one to replace' : '')
                : names.length ? 'Choose a preset to apply to this plot' : 'No presets yet: use Save ▸ Save as preset…';
        };
        pick.title = saving ? 'Save as preset' : 'Load preset';
        fill();
        let chosen;
        saving && pick.onDidChangeValue(fill);
        pick.onDidTriggerItemButton(async (e) => {
            const { [e.item.label]: _gone, ...rest } = getPresets();
            await setPresets(rest);
            fill();
        });
        pick.onDidAccept(() => {
            chosen = (pick.selectedItems[0] && pick.selectedItems[0].label) || (saving && pick.value.trim()) || undefined;
            pick.hide();
        });
        pick.onDidHide(() => {
            pick.dispose();
            resolve(chosen);
        });
        pick.show();
    });
}

function openPlot(uri, media, existingPanel) {
    const main = uri.fsPath;
    const panel =
        existingPanel ||
        vscode.window.createWebviewPanel(VIEW, path.basename(main), vscode.ViewColumn.Active, { retainContextWhenHidden: true });
    const view = panel.webview;
    view.options = { enableScripts: true, localResourceRoots: [media] };
    let extra = []; // other files whose columns were added in Options
    let watchers = [];
    let timer;

    const read = async (file) => {
        try {
            return { path: file, name: path.basename(file), text: await fs.promises.readFile(file, 'utf8') };
        } catch (err) {
            return { path: file, name: path.basename(file), text: '', error: String(err.message || err) };
        }
    };
    const sendData = async () => view.postMessage({ type: 'data', files: await Promise.all([main, ...extra].map(read)) });

    const stopWatching = () => {
        watchers.forEach((w) => w.close());
        watchers = [];
    };
    const watch = () => {
        stopWatching();
        for (const file of [main, ...extra]) {
            try {
                watchers.push(
                    fs.watch(file, () => {
                        clearTimeout(timer);
                        timer = setTimeout(() => {
                            sendData();
                            watch(); // editors that replace the file need a fresh watcher
                        }, 100);
                    })
                );
            } catch {
                /* file vanished: the next refresh reports it */
            }
        }
    };
    let live = false;

    view.onDidReceiveMessage(async (m) => {
        switch (m.type) {
            case 'ready':
                view.postMessage({ type: 'init', theme: theme(), saved: readSaved(main)[saveKeyFor(main)], presets: getPresets() });
                break;
            case 'files': // the webview says which extra files its options use
                extra = (m.paths || []).filter((p) => p !== main);
                await sendData();
                if (live) watch();
                break;
            case 'pickFile': {
                const picked = await vscode.window.showOpenDialog({
                    canSelectMany: true,
                    defaultUri: vscode.Uri.file(path.dirname(main)),
                    filters: { Data: ['csv', 'tsv', 'dat', 'txt', 'xvg'], All: ['*'] }
                });
                if (picked && picked.length) view.postMessage({ type: 'picked', paths: picked.map((p) => p.fsPath) });
                break;
            }
            case 'live':
                live = !!m.on;
                live ? watch() : stopWatching();
                break;
            case 'theme':
                await vscode.workspace.getConfiguration('dataPlotter').update('theme', m.theme, vscode.ConfigurationTarget.Global);
                break;
            case 'save': {
                // sent a moment after every change; without an open folder there is nowhere to keep them
                const target = saveFileFor(main);
                if (!target) {
                    break;
                }
                try {
                    const all = readSaved(main);
                    all[saveKeyFor(main)] = m.options;
                    await fs.promises.mkdir(path.dirname(target), { recursive: true });
                    await fs.promises.writeFile(target, JSON.stringify(all, null, 2));
                } catch (err) {
                    view.postMessage({ type: 'status', text: 'Could not save the options: ' + (err.message || err) });
                }
                break;
            }
            case 'presetSave': {
                const name = m.name || (await pickPreset(true));
                if (name && name.trim()) {
                    await setPresets({ ...getPresets(), [name.trim()]: m.preset });
                    view.postMessage({ type: 'status', text: name.trim() === 'Default' ? 'New files now start from these options' : 'Saved preset "' + name.trim() + '"' });
                }
                break;
            }
            case 'presetLoad': {
                const name = await pickPreset();
                if (name) view.postMessage({ type: 'preset', name });
                break;
            }
            case 'png': {
                const target = await vscode.window.showSaveDialog({
                    defaultUri: vscode.Uri.file(main.replace(/\.[^.\\/]*$/, '') + '.png'),
                    filters: { PNG: ['png'] }
                });
                if (target) {
                    await fs.promises.writeFile(target.fsPath, Buffer.from(m.data.split(',')[1], 'base64'));
                    view.postMessage({ type: 'status', text: 'Saved ' + path.basename(target.fsPath) });
                }
                break;
            }
            case 'error':
                vscode.window.showErrorMessage('Data Plotter: ' + m.text);
                break;
        }
    });

    panels.add(panel);
    panel.onDidDispose(() => {
        panels.delete(panel);
        stopWatching();
        clearTimeout(timer);
    });

    const base = view.asWebviewUri(media).toString();
    const csp = view.cspSource;
    view.html = fs
        .readFileSync(path.join(media.fsPath, 'plot.html'), 'utf8')
        .replace(/{{BASE}}/g, base)
        .replace(/{{CSP}}/g, csp)
        .replace('{{THEME}}', theme() === 'dark' ? 'dark' : 'light');
}

module.exports = { activate, deactivate() {} };
