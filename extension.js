// Data Plotter — extension side. It only moves files and settings around;
// parsing, plotting and the Options dialog all live in media/plot.js.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

const VIEW = 'dataPlotter.plot';
const SAVE_FILE = path.join('.vscode', 'data-plotter.json');
const panels = new Set();
let state; // VS Code's storage for this extension, shared by every folder

const theme = () => vscode.workspace.getConfiguration('dataPlotter').get('theme', 'light');

function activate(context) {
    const media = vscode.Uri.file(path.join(context.extensionPath, 'media'));
    state = context.globalState;
    context.subscriptions.push(
        vscode.commands.registerCommand('dataPlotter.plot', (uri) => {
            const target = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
            if (!target) {
                return vscode.window.showWarningMessage('Open or select a CSV file to plot.');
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
            { webviewOptions: { retainContextWhenHidden: true } }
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

/** Presets live in VS Code's own storage, so they are available in every folder. */
const getPresets = () => state.get('presets', {});
async function setPresets(all) {
    await state.update('presets', all);
    panels.forEach((p) => p.webview.postMessage({ type: 'presets', presets: all }));
}
/** A list of the presets to choose from; the bin on each row deletes it. Resolves to the chosen name. */
function pickPreset() {
    return new Promise((resolve) => {
        const pick = vscode.window.createQuickPick();
        const bin = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Delete this preset' };
        const fill = () => {
            const names = Object.keys(getPresets()).sort((a, b) => a.localeCompare(b));
            pick.items = names.map((label) => ({ label, description: label === 'Default' ? 'new files start from this' : '', buttons: [bin] }));
            pick.placeholder = names.length ? 'Choose a preset to apply to this plot' : 'No presets yet: use Save ▸ Save as preset…';
        };
        fill();
        let chosen;
        pick.onDidTriggerItemButton(async (e) => {
            const { [e.item.label]: _gone, ...rest } = getPresets();
            await setPresets(rest);
            fill();
        });
        pick.onDidAccept(() => {
            chosen = pick.selectedItems[0] && pick.selectedItems[0].label;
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
                    canSelectMany: false,
                    defaultUri: vscode.Uri.file(path.dirname(main)),
                    filters: { Data: ['csv', 'tsv', 'dat', 'txt'], All: ['*'] }
                });
                if (picked && picked[0]) view.postMessage({ type: 'picked', path: picked[0].fsPath });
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
                const name = m.name || (await vscode.window.showInputBox({
                    title: 'Save as preset',
                    prompt: 'Name of the preset. An existing preset with this name is replaced.',
                    validateInput: (v) => (v.trim() ? null : 'Type a name')
                }));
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
