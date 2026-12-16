// Data Plotter — everything the plot page does: read the CSV text, draw it with uPlot, the Options dialog.
(() => {
    'use strict';
    const vscode = acquireVsCodeApi();
    const $ = (id) => document.getElementById(id);
    const ROW = '#row'; // X choice "Row index"
    const SEP = '::'; // key of a column from another file: "<file name>::<column>"
    const PALETTE = ['#1f77b4', '#ff7f0e', '#2ca02c', '#d62728', '#9467bd', '#8c564b', '#e377c2', '#7f7f7f', '#bcbd22', '#17becf'];
    const THEMES = {
        light: { bg: '#ffffff', fg: '#1f1f1f', axis: '#000000', grid: '#e0e0e0', mark: '#555555' },
        dark: { bg: '#1e1e1e', fg: '#d4d4d4', axis: '#ffffff', grid: '#3a3a3a', mark: '#b0b0b0' }
    };

    let files = []; // [{path, name, table: {names, cols, rows}, error}] — files[0] is the file being plotted
    let computed = {}; // name -> Float64Array, from opt.computed
    let opt = null; // every choice made in Options (this is what "Save to workspace" stores)
    let saved; // options stored for this file name, if any
    let themeSetting = 'light';
    let charts = [];
    let view = null; // {min, max} while zoomed in, null at the home range
    let live = false;
    let markDown = null; // where the mouse went down, to tell a click from a zoom drag
    let marking = false; // "Mark" in the toolbar: a click on the plot pins a vertical line there
    let tab = 'Data';
    let presets = {}; // named sets of options kept by VS Code for every folder; 'Default' is what new files start from
    let lastSaved = ''; // opt as last written to the workspace
    let undo = []; // earlier states of opt, as JSON
    let redo = []; // states taken back with Undo
    let snap = ''; // opt as it was after the last change

    // ---------------------------------------------------------------- data

    /** Text of a CSV / TSV / whitespace-separated file -> numeric columns. Columns without any number are dropped. */
    function parseTable(text) {
        let lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
        let headerLine = null;
        if (lines.length && lines[0].trim().startsWith('#')) {
            headerLine = lines[0].replace(/^\s*#\s*/, ''); // np.savetxt writes "# a,b,c"
        }
        lines = lines.filter((l) => !l.trim().startsWith('#'));
        if (!lines.length) {
            return { names: [], cols: [], rows: 0 };
        }
        const probe = lines[Math.min(1, lines.length - 1)];
        const delim = [',', '\t', ';'].sort((a, b) => probe.split(b).length - probe.split(a).length)[0];
        const split = probe.includes(delim)
            ? (l) => l.split(delim).map((c) => c.trim().replace(/^"(.*)"$/, '$1'))
            : (l) => l.trim().split(/\s+/);
        const isNum = (c) => c !== '' && !isNaN(Number(c));
        if (headerLine === null && split(lines[0]).some((c) => c !== '' && !isNum(c))) {
            headerLine = lines.shift();
        }
        const width = Math.max(split(lines[0] || '').length, headerLine ? split(headerLine).length : 0);
        const raw = Array.from({ length: width }, () => new Float64Array(lines.length));
        for (let r = 0; r < lines.length; r++) {
            const cells = split(lines[r]);
            for (let c = 0; c < width; c++) {
                const v = cells[c];
                raw[c][r] = v === undefined || v === '' ? NaN : Number(v);
            }
        }
        const header = headerLine ? split(headerLine) : [];
        const names = [];
        const cols = [];
        raw.forEach((col, c) => {
            if (col.every((v) => v !== v)) {
                return; // empty or text column
            }
            let name = header[c] || 'col' + (c + 1);
            while (names.includes(name)) {
                name += '_';
            }
            names.push(name);
            cols.push(col);
        });
        return { names, cols, rows: lines.length };
    }

    const main = () => files[0].table;
    const mainNames = () => [...main().names, ...opt.computed.map((c) => c.name).filter((n) => computed[n])];
    /** Every series that can be ticked as Y. */
    function allKeys() {
        const keys = mainNames();
        files.slice(1).forEach((f) => f.table.names.forEach((n) => keys.push(f.name + SEP + n)));
        return keys;
    }
    /** Which file a series key belongs to, and its values. */
    function columnOf(key) {
        if (computed[key]) {
            return { file: 0, y: computed[key] };
        }
        const i = main().names.indexOf(key);
        if (i >= 0) {
            return { file: 0, y: main().cols[i] };
        }
        for (let f = 1; f < files.length; f++) {
            const prefix = files[f].name + SEP;
            const c = key.startsWith(prefix) ? files[f].table.names.indexOf(key.slice(prefix.length)) : -1;
            if (c >= 0) {
                return { file: f, y: files[f].table.cols[c] };
            }
        }
        return null;
    }
    /** X values for a file: the chosen column (same name in other files, else their first column) or the row number. */
    function xOf(f) {
        const t = files[f].table;
        if (opt.x !== ROW) {
            if (f === 0 && computed[opt.x]) {
                return computed[opt.x];
            }
            const i = t.names.indexOf(opt.x);
            if (i >= 0 || t.cols.length) {
                return t.cols[Math.max(i, 0)];
            }
        }
        return Float64Array.from({ length: t.rows }, (_, i) => i);
    }

    /** Evaluate opt.computed over the main file. Expressions use column names, Math functions and col("name"). */
    function runComputed() {
        computed = {};
        let error = '';
        const t = main();
        for (const { name, expr } of opt.computed) {
            if (!name || !expr || t.names.includes(name)) {
                continue;
            }
            const C = {};
            t.names.forEach((n, i) => (C[n] = t.cols[i]));
            Object.assign(C, computed);
            const ident = /^[A-Za-z_$][\w$]*$/;
            const used = Object.keys(C).filter((n) => ident.test(n) && new RegExp('(^|[^\\w$.])' + n.replace(/\$/g, '\\$') + '($|[^\\w$])').test(expr));
            const maths = Object.getOwnPropertyNames(Math).filter((m) => !used.includes(m));
            const out = new Float64Array(t.rows);
            try {
                new Function(
                    'C', 'n', 'out',
                    'const {' + maths.join(',') + '} = Math; let i = 0;' +
                        'const col = (k) => { if (!C[k]) throw new Error("no column " + k); return C[k][i]; };' +
                        'for (i = 0; i < n; i++) {' + used.map((n) => 'const ' + n + ' = C.' + n + '[i];').join('') +
                        'out[i] = (' + expr + '); }'
                )(C, t.rows, out);
                computed[name] = out;
            } catch (err) {
                error = name + ': ' + err.message;
            }
        }
        $('dialog-error').textContent = error;
    }

    /** [x, y1, y2…] of one file for uPlot: x ascending, gaps as null. */
    function tableFor(f, ys) {
        const x = xOf(f);
        const n = x.length;
        let order = null;
        for (let i = 0, prev = -Infinity; i < n; i++) {
            const v = x[i];
            if (v !== v || v < prev || (opt.xLog && v <= 0)) {
                order = [];
                break;
            }
            prev = v;
        }
        if (order) {
            for (let i = 0; i < n; i++) {
                if (x[i] === x[i] && !(opt.xLog && x[i] <= 0)) {
                    order.push(i);
                }
            }
            order.sort((a, b) => x[a] - x[b]);
        }
        const pick = (arr) => (order ? Float64Array.from(order, (i) => arr[i]) : arr);
        const clean = (arr) => {
            const bad = (v) => v !== v || (opt.yLog && v <= 0);
            return arr.some(bad) ? Array.from(arr, (v) => (bad(v) ? null : v)) : arr;
        };
        return [pick(x), ...ys.map((y) => clean(pick(y)))];
    }

    // ---------------------------------------------------------------- options

    function defaults() {
        const names = main().names;
        return {
            x: names.length > 1 ? names[0] : ROW,
            y: names.length > 1 ? names.slice(1) : names.slice(),
            files: [], computed: [], style: {},
            title: '', xLabel: '', yLabel: '', digits: null, axisColor: '', grid: true,
            xMin: null, xMax: null, yMin: null, yMax: null, xLog: false, yLog: false,
            layout: 'single', groups: [], lines: [],
            legend: true, liveLegend: true, cursor: true,
            imageScale: 2
        };
    }
    /** Drop choices that no longer exist in the data (renamed columns, removed files). */
    function validate() {
        const d = defaults();
        opt = Object.assign(d, opt);
        opt.files = files.slice(1).map((f) => f.path);
        runComputed();
        const keys = allKeys();
        if (opt.x !== ROW && !mainNames().includes(opt.x)) {
            opt.x = d.x;
        }
        const had = opt.y.length;
        opt.y = keys.filter((k) => opt.y.includes(k)); // always in file order, whatever order they were ticked in
        if (!opt.y.length && had) {
            opt.y = d.y.filter((k) => k !== opt.x || d.y.length === 1);
        }
        opt.groups = opt.groups.map((g) => (Array.isArray(g) ? { keys: g } : g)); // older saved options stored plain lists
        opt.groups.forEach((g) => (g.keys = (g.keys || []).filter((k) => opt.y.includes(k))));
        opt.lines = (opt.lines || []).filter((l) => l && (l.axis === 'x' || l.axis === 'y'));
    }
    const styleOf = (key) => opt.style[key] || {};
    const labelOf = (key) => styleOf(key).label || key.replace(SEP, ': ');
    /** A series keeps its colour when other columns are ticked or unticked: it depends on the column's place in the file. */
    function colorOf(key) {
        const all = allKeys().filter((k) => k !== opt.x);
        return styleOf(key).color || PALETTE[Math.max(all.indexOf(key), 0) % PALETTE.length];
    }
    const rgba = (hex, a) => (a == null || a >= 1 ? hex : `rgba(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(',')},${a})`);
    const maxGroups = () => (opt.y.length < 2 ? 0 : Math.min(Math.pow(2, Math.min(opt.y.length, 10)) - 1, 64));
    /** The subplots: {keys, title, xLabel, yLabel} per plot. */
    function panels() {
        if (opt.layout === 'single') {
            return [{ keys: opt.y }];
        }
        const groups = opt.groups.filter((g) => g.keys.length);
        const grouped = new Set(groups.flatMap((g) => g.keys));
        return [...groups, ...opt.y.filter((k) => !grouped.has(k)).map((k) => ({ keys: [k] }))];
    }

    // ---------------------------------------------------------------- drawing

    const theme = () => {
        if (themeSetting === 'auto') {
            return /vscode-(light|high-contrast-light)/.test(document.body.className) ? 'light' : 'dark';
        }
        return themeSetting === 'dark' ? 'dark' : 'light';
    };
    /** Up to `digits` significant digits; exponent form for very small / large numbers (6.78e-10). */
    function fmt(v, digits) {
        if (v == null || v !== v) {
            return '--';
        }
        if (v === 0) {
            return '0';
        }
        const a = Math.abs(v);
        if (a < 1e-3 || a >= 1e6) {
            return v.toExponential(digits - 1).replace(/\.?0+e/, 'e').replace('e+', 'e');
        }
        return String(Number(v.toPrecision(digits)));
    }
    const digits = () => Math.min(Math.max(opt.digits || 6, 1), 12);
    /** Axis ticks get extra digits when zoomed in far enough that neighbours would read the same. */
    function tickValues(u, splits, axis, space, incr) {
        const top = Math.max(...splits.map(Math.abs));
        const need = incr > 0 && top > 0 ? Math.ceil(Math.log10(top / incr)) + 1 : 0;
        const d = Math.min(Math.max(digits(), need), 15);
        return splits.map((v) => fmt(v, d));
    }
    function homeX(u) {
        const d = u.data[0];
        let lo = u.panel.xMin ?? opt.xMin ?? d[0];
        let hi = u.panel.xMax ?? opt.xMax ?? d[d.length - 1];
        if (!(hi > lo)) {
            lo = (lo ?? 0) - 1;
            hi = lo + 2;
        }
        return [lo, hi];
    }
    /** Put every chart at the zoomed range, or at the home range. */
    function applyView(list) {
        list.forEach((u) => {
            const [lo, hi] = view ? [view.min, view.max] : homeX(u);
            u.setScale('x', { min: lo, max: hi });
        });
    }

    /** Value of a series at x, linear between the two neighbouring samples; null outside the data or inside a gap. */
    function valueAt(xs, ys, x, span) {
        const n = xs.length;
        if (!n || !(x >= xs[0] && x <= xs[n - 1])) {
            return null;
        }
        let lo = 0;
        let hi = n - 1;
        while (hi - lo > 1) {
            const m = (lo + hi) >> 1;
            xs[m] <= x ? (lo = m) : (hi = m);
        }
        if (xs[hi] === x) {
            lo = hi;
        }
        if (xs[lo] === x && ys[lo] != null) {
            return ys[lo];
        }
        if (span) {
            while (lo > 0 && ys[lo] == null) lo--;
            while (hi < n - 1 && ys[hi] == null) hi++;
        }
        if (lo === hi || ys[lo] == null || ys[hi] == null) {
            return null;
        }
        return ys[lo] + ((ys[hi] - ys[lo]) * (x - xs[lo])) / (xs[hi] - xs[lo]);
    }
    /** X positions where a series passes through the value v, between samples i0 and i1 (at most 40). */
    function crossings(xs, ys, v, i0, i1, span) {
        const out = [];
        let p = -1;
        for (let i = i0; i <= i1 && out.length < 40; i++) {
            if (ys[i] == null) {
                p = span ? p : -1;
                continue;
            }
            if (ys[i] === v) {
                (p < 0 || ys[p] !== v) && out.push(xs[i]);
            } else if (p >= 0 && (ys[p] - v) * (ys[i] - v) < 0) {
                out.push(xs[p] + ((v - ys[p]) * (xs[i] - xs[p])) / (ys[i] - ys[p]));
            }
            p = i;
        }
        return out;
    }
    const xName = () => (opt.x === ROW ? 'index' : opt.x);
    const pinned = () => (opt.legend ? opt.lines.find((l) => l.axis === 'x' && l.legend && l.value != null) : null);

    /** The lines from the Lines tab, drawn over a finished plot, with the values where they meet each series. */
    function drawLines(u) {
        const lines = opt.lines.filter((l) => l.value != null);
        u.over.querySelectorAll('.line-x').forEach((b) => b.remove());
        if (!lines.length) {
            return;
        }
        const handle = (line, left, top) => {
            if (u.still) {
                return;
            }
            const stop = (e) => e.stopPropagation(); // not a zoom drag, not a new mark
            u.over.appendChild(el('button', {
                className: 'line-x', title: 'Remove this line', style: `left:${left}px;top:${top}px`, onmousedown: stop, ondblclick: stop,
                onclick: (e) => (stop(e), opt.lines.splice(opt.lines.indexOf(line), 1), changed(!$('dialog').hidden))
            }, '✕'));
        };
        const t = THEMES[theme()];
        const s = uPlot.pxRatio * (u.K || 1);
        const { ctx, bbox: b } = u;
        const [xs] = u.data;
        const right = b.left + b.width;
        const inside = (v, lo, hi) => v === v && v >= lo - 1 && v <= hi + 1;
        ctx.save();
        ctx.font = `${11 * s}px system-ui, sans-serif`;
        ctx.lineJoin = 'round';
        const tag = (str, x, y, color, align, base) => {
            ctx.textAlign = align;
            ctx.textBaseline = base;
            ctx.lineWidth = 3 * s;
            ctx.strokeStyle = t.bg;
            ctx.strokeText(str, x, y); // a halo in the background colour keeps the number readable over lines
            ctx.fillStyle = color;
            ctx.fillText(str, x, y);
        };
        const dot = (x, y, color) => {
            ctx.beginPath();
            ctx.arc(x, y, 3.5 * s, 0, 2 * Math.PI);
            ctx.fillStyle = t.bg;
            ctx.fill();
            ctx.lineWidth = 1.5 * s;
            ctx.strokeStyle = color;
            ctx.stroke();
        };
        const rule = (x0, y0, x1, y1, color) => {
            ctx.beginPath();
            ctx.setLineDash([5 * s, 4 * s]);
            ctx.moveTo(x0, y0);
            ctx.lineTo(x1, y1);
            ctx.lineWidth = s;
            ctx.strokeStyle = color;
            ctx.stroke();
            ctx.setLineDash([]);
        };
        const d = digits();
        const shown = u.series.map((sr, i) => i > 0 && sr.show);
        for (const line of lines) {
            const color = line.color || t.mark;
            const v = line.value;
            if (line.axis === 'x') {
                const px = Math.round(u.valToPos(v, 'x', true));
                if (!inside(px, b.left, right)) {
                    continue;
                }
                const flip = px > right - 90 * s;
                rule(px, b.top, px, b.top + b.height, color);
                handle(line, (px - b.left) / s, b.height / s - 9);
                tag(line.label || xName() + ' = ' + fmt(v, d), px + (flip ? -5 : 5) * s, b.top + 3 * s, color, flip ? 'right' : 'left', 'top');
                shown.forEach((on, i) => {
                    const y = on && line.values ? valueAt(xs, u.data[i], v, u.span) : null;
                    const py = y == null ? NaN : u.valToPos(y, 'y', true);
                    if (inside(py, b.top, b.top + b.height)) {
                        dot(px, py, u.colors[i]);
                        tag(fmt(y, d), px + (flip ? -7 : 7) * s, py, u.colors[i], flip ? 'right' : 'left', 'middle');
                    }
                });
            } else {
                const py = Math.round(u.valToPos(v, 'y', true));
                if (!inside(py, b.top, b.top + b.height)) {
                    continue;
                }
                rule(b.left, py, right, py, color);
                handle(line, 9, (py - b.top) / s);
                tag(line.label || 'y = ' + fmt(v, d), right - 4 * s, py - 3 * s, color, 'right', 'bottom');
                const [i0, i1] = u.series[0].idxs || [0, xs.length - 1];
                shown.forEach((on, i) => {
                    const hits = on && line.values ? crossings(xs, u.data[i], v, Math.max(i0 - 1, 0), Math.min(i1 + 1, xs.length - 1), u.span) : [];
                    hits.forEach((x) => {
                        const px = u.valToPos(x, 'x', true);
                        if (inside(px, b.left, right)) {
                            dot(px, py, u.colors[i]);
                            tag(fmt(x, d), px, py - 6 * s, u.colors[i], 'center', 'bottom');
                        }
                    });
                });
            }
        }
        ctx.restore();
    }
    /** With a line marked "in legend", the legend shows the values at that X whenever the cursor is not giving its own. */
    function pinLegend(u) {
        const pin = pinned();
        if (!pin || (opt.liveLegend && !u.still && u.cursor.idx != null)) {
            return;
        }
        const rows = [...u.root.querySelectorAll('.u-legend .u-series')];
        rows.forEach((row, r) => {
            const i = u.series.length - rows.length + r;
            const cell = row.querySelector('.u-value');
            if (cell) {
                cell.textContent = fmt(i === 0 ? pin.value : valueAt(u.data[0], u.data[i], pin.value, u.span), digits());
            }
        });
    }
    /** Marker shapes other than the round dot uPlot draws itself. */
    function markerPaths(shape, size) {
        return (u, si, i0, i1, only) => {
            const r = (size / 2) * uPlot.pxRatio;
            const path = new Path2D();
            const xs = u.data[0];
            const ys = u.data[si];
            const one = (i) => {
                if (ys[i] == null) {
                    return;
                }
                const x = Math.round(u.valToPos(xs[i], 'x', true));
                const y = Math.round(u.valToPos(ys[i], 'y', true));
                if (shape === 'square') {
                    path.rect(x - r, y - r, 2 * r, 2 * r);
                } else if (shape === 'triangle' || shape === 'diamond') {
                    const pts = shape === 'triangle' ? [[0, -1.15], [1.1, 0.85], [-1.1, 0.85]] : [[0, -1.3], [1.1, 0], [0, 1.3], [-1.1, 0]];
                    pts.forEach(([dx, dy], k) => (k ? path.lineTo(x + dx * r, y + dy * r) : path.moveTo(x + dx * r, y + dy * r)));
                    path.closePath();
                } else {
                    const a = shape === 'cross' ? [[-1, -1, 1, 1], [1, -1, -1, 1]] : [[-1.2, 0, 1.2, 0], [0, -1.2, 0, 1.2]];
                    a.forEach(([x0, y0, x1, y1]) => (path.moveTo(x + x0 * r, y + y0 * r), path.lineTo(x + x1 * r, y + y1 * r)));
                }
            };
            if (only) {
                only.forEach(one);
            } else {
                for (let i = i0; i <= i1; i++) one(i);
            }
            const clip = new Path2D();
            clip.rect(u.bbox.left - 2 * r, u.bbox.top - 2 * r, u.bbox.width + 4 * r, u.bbox.height + 4 * r);
            return { stroke: path, fill: path, clip, flags: 3 };
        };
    }

    const SNAP = 0.25; // line points snap to quarter pixels: smooth curves, and samples closer than that are still merged
    const MARKERS = [['', 'none'], ['circle', '● circle'], ['square', '■ square'], ['triangle', '▲ triangle'], ['diamond', '◆ diamond'], ['cross', '✕ cross'], ['plus', '+ plus']];

    /** K scales everything drawn (fonts, line widths, spacing): 1 on screen, larger for a saved image. */
    function makeChart(host, panel, width, height, still, K = 1) {
        const t = THEMES[theme()];
        const byFile = new Map();
        panel.keys.forEach((k) => {
            const c = columnOf(k);
            if (c) {
                byFile.set(c.file, [...(byFile.get(c.file) || []), { key: k, y: c.y }]);
            }
        });
        const ordered = [...byFile.values()].flat();
        const tables = [...byFile.entries()].map(([f, list]) => tableFor(f, list.map((s) => s.y)));
        const data = tables.length === 1 ? tables[0] : uPlot.join(tables); // different files: merged on X, gaps where a file has no sample
        const axisColor = opt.axisColor || t.axis;
        const d = digits();
        const value = (u, v) => fmt(v, d);
        const axis = (label) => ({
            label, stroke: axisColor, values: tickValues, font: `${12 * K}px system-ui, sans-serif`, labelFont: `600 ${12 * K}px system-ui, sans-serif`,
            size: 50 * K, labelSize: 30 * K, gap: 5 * K,
            grid: { show: opt.grid, stroke: t.grid, width: K }, ticks: { stroke: axisColor, width: K, size: 10 * K }
        });
        const yRange = (u, min, max) => {
            const auto = min == null ? [0, 1] : opt.yLog ? uPlot.rangeLog(min, max, 10, true) : uPlot.rangeNum(min, max, 0.1, true);
            return [panel.yMin ?? opt.yMin ?? auto[0], panel.yMax ?? opt.yMax ?? auto[1]];
        };
        const yName = panel.yLabel || opt.yLabel || (ordered.length <= 3 ? ordered.map((s) => labelOf(s.key)).join(', ') : '');
        const labelChars = Math.max(xName().length, ...ordered.map((s) => labelOf(s.key).length));
        const values = !!pinned() || (opt.liveLegend && !still); // does the legend carry numbers?
        const valChars = values ? Math.max(d + 7, 12) + 1 : 0;
        host.style.setProperty('--val', valChars + 'ch');
        host.style.setProperty('--cell', Math.min(labelChars, 40) + valChars + 7 + 'ch');
        const colors = ordered.map((s) => colorOf(s.key));

        const u = new uPlot(
            {
                width, height,
                title: panel.title || undefined,
                series: [
                    { label: xName(), value },
                    ...ordered.map((s, i) => {
                        const st = styleOf(s.key);
                        const stroke = rgba(colors[i], st.alpha);
                        const lw = (st.width || 2) * K;
                        const marker = st.marker || (st.points ? 'circle' : '');
                        const size = Math.max(lw * 3, 6 * K);
                        return {
                            label: labelOf(s.key), stroke, width: lw, pxAlign: SNAP, value, spanGaps: tables.length > 1,
                            points: {
                                show: !!marker, size, width: Math.max(lw * 0.6, K), stroke, fill: stroke,
                                ...(marker && marker !== 'circle' ? { paths: markerPaths(marker, size) } : {})
                            }
                        };
                    })
                ],
                axes: [{ ...axis(panel.xLabel || opt.xLabel || xName()), space: 50 * K }, { ...axis(yName), size: (self, vals) => (vals ? Math.max(...vals.map((v) => v.length), 3) * 7.5 + 30 : 50) * K, space: 30 * K }],
                scales: { x: { time: false, distr: opt.xLog ? 3 : 1 }, y: { distr: opt.yLog ? 3 : 1, range: yRange } },
                legend: { show: opt.legend, live: values },
                cursor: {
                    show: opt.cursor && !still,
                    sync: still ? undefined : { key: 'data-plotter' },
                    drag: { x: true, y: false },
                    // the point under the cursor: a ring in the series colour, filled with the background, so it stands out from the line
                    points: { size: 11, width: 2.5, stroke: (self, i) => colors[i - 1], fill: t.bg },
                    bind: {
                        dblclick: () => () => {
                            view = null;
                            applyView(charts);
                            return null;
                        }
                    }
                },
                hooks: {
                    draw: [drawLines],
                    setLegend: [pinLegend],
                    setScale: [
                        (self, key) => {
                            if (key !== 'x' || !self.ready) {
                                return;
                            }
                            const { min, max } = self.scales.x;
                            const [lo, hi] = view ? [view.min, view.max] : homeX(self);
                            if ((min === lo && max === hi) || !(max > min)) {
                                return; // our own applyView, not a zoom
                            }
                            view = { min, max }; // a drag zoom on one subplot applies to all of them
                            applyView(charts.filter((c) => c !== self));
                        }
                    ]
                }
            },
            data,
            host
        );
        u.panel = panel;
        u.K = K;
        u.colors = [null, ...colors];
        u.span = tables.length > 1;
        u.still = still;
        if (!still) {
            // "Mark" in the toolbar: a click (not a drag) pins a vertical line at the sample under the cursor; a click on a line removes it
            u.over.addEventListener('mousedown', (e) => (markDown = [e.clientX, e.clientY]));
            u.over.addEventListener('click', (e) => {
                const i = u.cursor.idx;
                if (!marking || i == null || !markDown || Math.abs(e.clientX - markDown[0]) + Math.abs(e.clientY - markDown[1]) > 4) {
                    return;
                }
                // A second click on the same sample (or on the line) takes the mark away again, so a double-click leaves none.
                const x = u.data[0][i];
                const near = opt.lines.findIndex((l) => l.axis === 'x' && l.value != null && (l.value === x || Math.abs(u.valToPos(l.value, 'x') - u.cursor.left) < 6));
                if (near >= 0) {
                    opt.lines.splice(near, 1);
                } else {
                    opt.lines.push({ axis: 'x', value: x, values: true, legend: !opt.lines.some((l) => l.legend) });
                }
                changed(!$('dialog').hidden);
            });
        }
        return u;
    }

    const MIN_W = 240; // narrower than this and side-by-side subplots wrap onto the next row
    const MIN_H = 110;
    const gridCols = (list) => Math.max(1, Math.min(list.want, Math.floor(list.host.clientWidth / (MIN_W * list.K))));

    /** Build every subplot into `host` and size them so plots, titles and legends fit it exactly. */
    async function draw(host, still, K = 1) {
        host.textContent = '';
        const list = panels();
        const made = [];
        made.host = host;
        made.K = K;
        made.want = opt.layout === 'horizontal' ? list.length : opt.layout === 'grid' ? Math.ceil(Math.sqrt(list.length)) : 1;
        const cols = gridCols(made);
        const w = Math.max(Math.floor(host.clientWidth / cols), 120);
        const h = Math.max(Math.floor(host.clientHeight / Math.ceil(list.length / cols)) - 40 * K, MIN_H * K);
        list.forEach((panel) => {
            const cell = document.createElement('div');
            cell.className = 'cell';
            host.appendChild(cell);
            made.push(makeChart(cell, panel, w, h, still, K));
        });
        applyView(made);
        await fit(made);
        made.forEach((u) => {
            pinLegend(u);
            u.ready = !still; // from here on a change of the X range is the user zooming
        });
        return made;
    }
    /** Resize charts to their container. Legends keep a fixed height for a given width, so this settles at once. */
    async function fit(list) {
        const host = list.host;
        if (!list.length || host.clientWidth < 16) {
            return;
        }
        for (let pass = 0; pass < 2; pass++) {
            const cols = gridCols(list);
            const rows = Math.ceil(list.length / cols);
            const w = Math.max(Math.floor(host.clientWidth / cols), 120);
            list.forEach((u) => u.width !== w && u.setSize({ width: w, height: u.height }));
            await new Promise((r) => requestAnimationFrame(r)); // legends re-wrap to the new width first
            let chrome = 0; // height of titles and legends, row by row
            for (let r = 0; r < rows; r++) {
                chrome += Math.max(...list.slice(r * cols, (r + 1) * cols).map((u) => u.root.offsetHeight - u.height + 4));
            }
            const h = Math.max(Math.floor((host.clientHeight - chrome) / rows), MIN_H * list.K);
            list.forEach((u) => u.height !== h && u.setSize({ width: u.width, height: h }));
            const scroll = rows * h + chrome > host.clientHeight + 1;
            if (host.classList.contains('scroll') === scroll) {
                break;
            }
            host.classList.toggle('scroll', scroll); // the scrollbar changes the width: one more pass
        }
    }

    let pending = false;
    let generation = 0;
    /**
     * Redraw from scratch on the next frame (cheap: uPlot builds a chart in a few milliseconds).
     * The new plots are built out of sight and swapped in once sized, so nothing jumps while options change.
     */
    function render() {
        if (pending || !opt) {
            return;
        }
        pending = true;
        requestAnimationFrame(async () => {
            pending = false;
            const mine = ++generation;
            const host = $('plots');
            document.body.className = theme();
            $('title').textContent = opt.title;
            if (!opt.y.length) {
                charts.forEach((u) => u.destroy());
                charts = [];
                host.textContent = files[0].error || (main().names.length ? 'No Y column is ticked (Options, Data tab).' : 'No numeric columns to plot in this file.');
                return;
            }
            const sheet = el('div', { className: 'sheet', style: 'visibility:hidden' });
            host.appendChild(sheet);
            const made = await draw(sheet, false);
            if (mine !== generation) {
                made.forEach((u) => u.destroy()); // a newer redraw has started
                sheet.remove();
                return;
            }
            charts.forEach((u) => u.destroy());
            [...host.childNodes].forEach((n) => n !== sheet && n.remove());
            sheet.style.visibility = '';
            charts = made;
        });
    }
    new ResizeObserver(() => requestAnimationFrame(() => charts.length && fit(charts))).observe($('plots'));

    // ---------------------------------------------------------------- PNG

    /**
     * The plot as a canvas, with title and legend: laid out as on screen, with 1, 2, 4 or 6 times its pixels
     * (Options, Layout) so it stays sharp when enlarged or printed.
     */
    async function exportCanvas() {
        const t = THEMES[theme()];
        const s = window.devicePixelRatio || 1;
        const K = (opt.imageScale || 2) / s; // drawn at this scale, the canvases come out at imageScale × the size on screen
        const W = Math.round($('plots').clientWidth * K);
        const H = Math.round(($('plots').clientHeight + $('title').offsetHeight) * K);
        const stage = document.createElement('div');
        stage.style.cssText = `position:fixed;left:-100000px;top:0;width:${W}px;height:${H}px;display:flex;flex-direction:column;background:${t.bg};--k:${K}`;
        stage.innerHTML = `<div style="text-align:center;font-weight:600;font-size:${15 * K}px"></div><div style="flex:1 1 auto;min-height:0"></div>`;
        stage.firstChild.textContent = opt.title;
        document.body.appendChild(stage);
        const made = await draw(stage.lastChild, true, K);
        const pin = pinned();
        await new Promise((r) => setTimeout(r, 80)); // let uPlot paint
        const canvas = document.createElement('canvas');
        canvas.width = W * s;
        canvas.height = H * s;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = t.bg;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        const origin = stage.getBoundingClientRect();
        const at = (el) => {
            const r = el.getBoundingClientRect();
            return { x: (r.left - origin.left) * s, y: (r.top - origin.top) * s, w: r.width * s, h: r.height * s };
        };
        ctx.fillStyle = t.fg;
        ctx.textBaseline = 'middle';
        if (opt.title) {
            const r = at(stage.firstChild);
            ctx.font = `600 ${15 * s * K}px system-ui, sans-serif`;
            ctx.textAlign = 'center';
            ctx.fillText(opt.title, r.x + r.w / 2, r.y + r.h / 2);
        }
        ctx.textAlign = 'left';
        made.forEach((u) => {
            const r = at(u.ctx.canvas);
            ctx.drawImage(u.ctx.canvas, r.x, r.y, r.w, r.h);
            const head = u.root.querySelector('.u-title');
            if (head) {
                const h = at(head);
                ctx.textAlign = 'center';
                ctx.font = `600 ${13 * s * K}px system-ui, sans-serif`;
                ctx.fillStyle = t.fg;
                ctx.fillText(head.textContent, h.x + h.w / 2, h.y + h.h / 2);
                ctx.textAlign = 'left';
            }
            // Without live values uPlot lists only the Y series, so match rows to series from the end.
            const legendRows = [...u.root.querySelectorAll('.u-legend .u-series')];
            legendRows.forEach((row, r) => {
                const i = u.series.length - legendRows.length + r;
                if ((i === 0 && !pin) || row.classList.contains('u-off')) {
                    return; // the X entry carries no line; it is listed only to say which X the values belong to
                }
                const l = at(row.querySelector('.u-label'));
                const v = pin && row.querySelector('.u-value');
                if (i > 0) {
                    const m = at(row.querySelector('.u-marker'));
                    ctx.strokeStyle = u.series[i].stroke(u, i);
                    ctx.lineWidth = 2 * s * K;
                    ctx.strokeRect(m.x + s * K, m.y + s * K, m.w - 2 * s * K, m.h - 2 * s * K);
                }
                ctx.fillStyle = t.fg;
                ctx.font = `600 ${12 * s * K}px system-ui, sans-serif`;
                ctx.fillText(u.series[i].label + (v ? ':' : ''), l.x, l.y + l.h / 2);
                if (v) {
                    ctx.font = `${11 * s * K}px system-ui, sans-serif`;
                    ctx.fillText(v.textContent, at(v).x, l.y + l.h / 2);
                }
            });
        });
        made.forEach((u) => u.destroy()); // only now: removing one plot early would shift the ones after it
        stage.remove();
        return canvas;
    }

    // ---------------------------------------------------------------- Options dialog

    /** Tiny DOM builder: el('label', {}, 'text', child…); `on*` props become listeners. */
    function el(tag, props, ...kids) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(props || {})) {
            k.startsWith('on') ? node.addEventListener(k.slice(2), v) : k in node ? (node[k] = v) : node.setAttribute(k, v);
        }
        node.append(...kids.flat().filter((k) => k != null));
        return node;
    }
    /** After an option changed: recompute, redraw, and optionally rebuild the dialog (when lists depend on it). */
    function changed(rebuild, dragging) {
        validate();
        dragging || track(); // a colour or slider being dragged is one step for Undo, taken when it is let go
        render();
        if (rebuild) {
            showTab();
        }
    }
    /** Remember the state before a change so Undo can go back to it. */
    function track(fresh) {
        const now = JSON.stringify(opt);
        if (!fresh && snap && now !== snap) {
            undo.push(snap);
            undo.length > 100 && undo.shift();
            redo = [];
        }
        snap = now;
        $('b-undo').disabled = !undo.length;
        persist();
    }
    /** Every change is written to the workspace a moment later, so nothing is lost when a tab closes or is replaced. */
    let saveTimer;
    function persist() {
        clearTimeout(saveTimer);
        if (snap !== lastSaved) {
            saveTimer = setTimeout(() => {
                lastSaved = snap;
                vscode.postMessage({ type: 'save', options: JSON.parse(snap) });
            }, 400);
        }
    }

    // ---------------------------------------------------------------- presets
    // A preset is a set of options with columns remembered by position (1st, 2nd, …), so it fits files whose
    // columns have other names. Columns from other files and computed columns are not part of a preset.

    function toPreset() {
        const names = main().names;
        const pos = (k) => names.indexOf(k);
        const { files: _f, computed: _c, preset: _p, ...p } = JSON.parse(snap);
        p.cols = names.length;
        p.x = opt.x === ROW ? ROW : pos(opt.x);
        p.y = opt.y.map(pos).filter((i) => i >= 0);
        p.style = Object.fromEntries(Object.entries(opt.style).filter(([k]) => pos(k) >= 0).map(([k, st]) => [pos(k), st]));
        p.groups = opt.groups.map((g) => ({ ...g, keys: g.keys.map(pos).filter((i) => i >= 0) }));
        return p;
    }
    /** Options for the current file from a preset. Columns the preset does not know are plotted with default style. */
    function fromPreset(p, name) {
        const names = main().names;
        const { cols, ...o } = JSON.parse(JSON.stringify(p));
        const at = (list) => list.map((i) => names[i]).filter((k) => k !== undefined);
        o.x = p.x === ROW ? ROW : names[p.x] ?? defaults().x;
        // what the preset ticked (X itself included, if it was), then the columns it does not know, minus X
        o.y = [...at(p.y), ...names.slice(cols).filter((k) => k !== o.x)].filter((k, i, all) => all.indexOf(k) === i);
        if (!o.y.length) {
            o.y = defaults().y;
        }
        o.style = Object.fromEntries(Object.entries(p.style || {}).filter(([i]) => names[i] !== undefined).map(([i, st]) => [names[i], st]));
        o.groups = (p.groups || []).map((g) => ({ ...g, keys: at(g.keys) }));
        o.preset = name;
        return o;
    }
    /** What Reset goes back to, and what a file without saved options starts from. */
    function baseOptions(name) {
        const use = presets[name] ? name : 'Default';
        return presets[use] ? fromPreset(presets[use], use) : defaults();
    }
    function applyPreset(name) {
        if (!presets[name]) {
            return;
        }
        const keep = { files: opt.files, computed: opt.computed };
        opt = Object.assign(fromPreset(presets[name], name), keep);
        view = null;
        changed(!$('dialog').hidden);
        status('Preset "' + name + '" applied');
    }

    let undoing = false;
    function undoLast(again) {
        const [from, to] = again === true ? [redo, undo] : [undo, redo];
        if (!from.length) {
            return;
        }
        const before = opt.files.join('\n');
        to.push(snap);
        opt = JSON.parse(from.pop());
        if (opt.files.join('\n') !== before) {
            undoing = true;
            sendFiles(opt.files); // the step added or removed a file: read them again
            return;
        }
        validate();
        track(true);
        render();
        $('dialog').hidden || showTab();
    }
    // Ctrl+Z / Ctrl+Y (Cmd on a Mac) anywhere on the plot; inside a text box they keep their usual meaning.
    window.addEventListener('keydown', (e) => {
        const key = e.key.toLowerCase();
        if (!(e.ctrlKey || e.metaKey) || e.altKey || !opt || /^(text|number)$/.test(e.target.type || '') || (key !== 'z' && key !== 'y')) {
            return;
        }
        e.preventDefault();
        undoLast(key === 'y' || e.shiftKey);
    });
    const numOrNull = (s) => (s.trim() === '' || isNaN(Number(s)) ? null : Number(s));
    const check = (label, value, set, rebuild) =>
        el('label', {}, el('input', { type: 'checkbox', checked: !!value, onchange: (e) => (set(e.target.checked), changed(rebuild)) }), label);
    const text = (value, set, placeholder) =>
        el('input', { type: 'text', value: value || '', placeholder: placeholder || '', onchange: (e) => (set(e.target.value.trim()), changed()) });
    const number = (value, set, placeholder) =>
        el('input', { type: 'number', step: 'any', value: value ?? '', placeholder: placeholder || 'auto', onchange: (e) => (set(numOrNull(e.target.value)), changed()) });
    const field = (label, input) => el('label', {}, label, input);
    const toggleIn = (list, key, on) => (on ? list.includes(key) || list.push(key) : list.splice(0, list.length, ...list.filter((k) => k !== key)));
    const select = (value, choices, set, rebuild) =>
        el('select', { onchange: (e) => (set(e.target.value), changed(rebuild)) }, choices.map(([v, label]) => el('option', { value: v, selected: v === (value || '') }, label)));
    const colour = (value, set, title) =>
        el('input', { type: 'color', value, title, oninput: (e) => (set(e.target.value), changed(false, true)), onchange: () => track() });
    const setStyle = (key, name, value) => {
        opt.style[key] = { ...styleOf(key), [name]: value };
        if (value === '' || value == null || value === false) {
            delete opt.style[key][name];
        }
    };

    const TABS = {
        Data() {
            const yBox = (keys, show) =>
                el('div', { className: 'box' }, keys.map((k) => check(show(k), opt.y.includes(k), (on) => toggleIn(opt.y, k, on))));
            const xChoices = [[ROW, 'Row index'], ...mainNames().map((n) => [n, n])];
            return [
                el('h4', {}, 'X axis'),
                el('select', { onchange: (e) => ((opt.x = e.target.value), (view = null), changed()) },
                    xChoices.map(([v, label]) => el('option', { value: v, selected: v === opt.x }, label))),
                el('h4', {}, 'Y columns'),
                el('div', { className: 'row' },
                    el('button', { onclick: () => ((opt.y = allKeys().filter((k) => k !== opt.x)), changed(true)) }, 'Select all'),
                    el('button', { onclick: () => ((opt.y = []), changed(true)) }, 'Select none')),
                yBox(mainNames(), (k) => k),
                files.slice(1).map((f) => [
                    el('div', { className: 'row' }, el('b', {}, f.name),
                        el('button', { title: 'Remove this file', onclick: () => sendFiles(opt.files.filter((p) => p !== f.path)) }, '✕')),
                    f.error ? el('div', { className: 'hint' }, f.error) : yBox(f.table.names.map((n) => f.name + SEP + n), (k) => k.split(SEP)[1])
                ]),
                el('div', { className: 'row' }, el('button', { onclick: () => vscode.postMessage({ type: 'pickFile' }) }, 'Add columns from another file…')),
                el('div', { className: 'hint' }, 'Columns from another file are drawn against that file\'s own X values (its column with the same name as X, otherwise its first column).'),
                el('h4', {}, 'Computed columns'),
                opt.computed.map((c, i) =>
                    el('div', { className: 'row' },
                        el('input', { type: 'text', value: c.name, placeholder: 'name', style: 'flex:0 0 14ch', onchange: (e) => ((c.name = e.target.value.trim()), changed(true)) }),
                        '=',
                        el('input', { type: 'text', value: c.expr, placeholder: 'position * 2', onchange: (e) => ((c.expr = e.target.value), changed(true)) }),
                        el('button', { onclick: () => (opt.computed.splice(i, 1), changed(true)) }, '✕'))),
                el('div', { className: 'row' }, el('button', { onclick: () => (opt.computed.push({ name: '', expr: '' }), showTab()) }, 'Add computed column')),
                el('div', { className: 'hint' }, 'Use column names and maths, e.g.  position * 2,  sqrt(a*a + b*b),  col("my column") - 1.  Then tick the new column under Y.')
            ];
        },
        Series() {
            return [
                opt.y.map((k) =>
                    el('div', { className: 'row' },
                        colour(colorOf(k), (v) => setStyle(k, 'color', v), 'Line colour'),
                        el('input', { type: 'text', value: styleOf(k).label || '', placeholder: labelOf(k), title: 'Label', onchange: (e) => (setStyle(k, 'label', e.target.value.trim()), changed()) }),
                        field('width', number(styleOf(k).width, (v) => setStyle(k, 'width', v), '2')),
                        field('opacity', el('input', {
                            type: 'range', min: 0.1, max: 1, step: 0.05, value: styleOf(k).alpha ?? 1, title: 'See-through lines show where they overlap',
                            oninput: (e) => (setStyle(k, 'alpha', Number(e.target.value) >= 1 ? null : Number(e.target.value)), changed(false, true)), onchange: () => track()
                        })),
                        field('marker', select(styleOf(k).marker || (styleOf(k).points ? 'circle' : ''), MARKERS, (v) => (setStyle(k, 'points', null), setStyle(k, 'marker', v)))))),
                el('div', { className: 'hint' }, 'Tick or untick columns in the Data tab. A marker is drawn at every sample.')
            ];
        },
        Axes() {
            return [
                el('h4', {}, 'Labels'),
                el('div', { className: 'row' }, 'X', text(opt.xLabel, (v) => (opt.xLabel = v), opt.x === ROW ? 'index' : opt.x)),
                el('div', { className: 'row' }, 'Y', text(opt.yLabel, (v) => (opt.yLabel = v), 'series names')),
                el('h4', {}, 'Range'),
                el('div', { className: 'row' }, field('X from', number(opt.xMin, (v) => ((opt.xMin = v), (view = null)))), field('to', number(opt.xMax, (v) => ((opt.xMax = v), (view = null)))),
                    check('log scale', opt.xLog, (on) => (opt.xLog = on))),
                el('div', { className: 'row' }, field('Y from', number(opt.yMin, (v) => (opt.yMin = v))), field('to', number(opt.yMax, (v) => (opt.yMax = v))),
                    check('log scale', opt.yLog, (on) => (opt.yLog = on))),
                el('div', { className: 'hint' }, 'Leave a box empty for automatic. On a log scale, values of zero or below are not drawn.'),
                el('h4', {}, 'Look'),
                el('div', { className: 'row' },
                    field('Digits', number(opt.digits, (v) => (opt.digits = v), '6')),
                    field('Axis colour', colour(opt.axisColor || THEMES[theme()].axis, (v) => (opt.axisColor = v))),
                    el('button', { onclick: () => ((opt.axisColor = ''), changed(true)) }, 'Default colour'),
                    check('Grid', opt.grid, (on) => (opt.grid = on)))
            ];
        },
        Layout() {
            const layouts = [['single', 'One plot'], ['vertical', 'Subplots, stacked'], ['horizontal', 'Subplots, side by side'], ['grid', 'Subplots, grid']];
            return [
                el('h4', {}, 'Title'),
                el('div', { className: 'row' }, text(opt.title, (v) => (opt.title = v), 'none')),
                el('h4', {}, 'Subplots'),
                el('select', { onchange: (e) => ((opt.layout = e.target.value), changed(true)) },
                    layouts.map(([v, label]) => el('option', { value: v, selected: v === opt.layout }, label))),
                opt.layout === 'single' ? null : [
                    opt.groups.map((g, i) =>
                        el('div', { className: 'box' },
                            el('div', { className: 'row' }, el('b', {}, 'Group ' + (i + 1)),
                                opt.y.map((k) => check(labelOf(k), g.keys.includes(k), (on) => toggleIn(g.keys, k, on))),
                                el('button', { title: 'Remove this group', style: 'margin-left:auto', onclick: () => (opt.groups.splice(i, 1), changed(true)) }, '✕')),
                            el('div', { className: 'row' },
                                text(g.title, (v) => (g.title = v), 'title'),
                                text(g.xLabel, (v) => (g.xLabel = v), 'X label'),
                                text(g.yLabel, (v) => (g.yLabel = v), 'Y label')),
                            el('div', { className: 'row' },
                                field('X from', number(g.xMin, (v) => ((g.xMin = v), (view = null)))), field('to', number(g.xMax, (v) => ((g.xMax = v), (view = null)))),
                                field('Y from', number(g.yMin, (v) => (g.yMin = v))), field('to', number(g.yMax, (v) => (g.yMax = v)))))),
                    el('div', { className: 'row' },
                        el('button', { disabled: opt.groups.length >= maxGroups(), onclick: () => (opt.groups.push({ keys: [] }), showTab()) }, 'Add group')),
                    el('div', { className: 'hint' }, 'Each group is one subplot with its own title, axis labels and ranges (empty = as in the Axes tab); a series can be in several groups. Series in no group get a subplot of their own. Subplots that do not fit side by side continue on the next row.')
                ],
                el('h4', {}, 'Legend and cursor'),
                el('div', { className: 'row' },
                    check('Show legend', opt.legend, (on) => (opt.legend = on)),
                    check('Values under the cursor in the legend', opt.liveLegend, (on) => (opt.liveLegend = on)),
                    check('Show cursor', opt.cursor, (on) => (opt.cursor = on))),
                el('h4', {}, 'Saved and copied images'),
                el('div', { className: 'row' },
                    field('Image resolution', select(String(opt.imageScale || 2), [['1', '1×'], ['2', '2×'], ['4', '4×'], ['6', '6×']], (v) => (opt.imageScale = Number(v))))),
                el('div', { className: 'hint' }, 'Times the size on screen, in pixels. Higher stays sharp when the image is enlarged or printed, and makes a bigger file.')
            ];
        }
    };
    TABS.Lines = () => [
        opt.lines.map((l, i) =>
            el('div', { className: 'row' },
                select(l.axis, [['x', 'Vertical, X ='], ['y', 'Horizontal, Y =']], (v) => ((l.axis = v), delete l.legend), true),
                number(l.value, (v) => (l.value = v), 'value'),
                text(l.label, (v) => (l.label = v), 'label (optional)'),
                colour(l.color || THEMES[theme()].mark, (v) => (l.color = v), 'Line colour'),
                check('values', l.values, (on) => (l.values = on)),
                Object.assign(check('in legend', l.legend, (on) => (opt.lines.forEach((o) => delete o.legend), on && (l.legend = true)), true),
                    { style: l.axis === 'x' ? '' : 'visibility:hidden' }), // kept in place for Y lines so the columns line up
                el('button', { title: 'Remove this line', onclick: () => (opt.lines.splice(i, 1), changed(true)) }, '✕'))),
        el('div', { className: 'row' }, el('button', { onclick: () => (opt.lines.push({ axis: 'x', value: null, values: true }), showTab()) }, 'Add line')),
        el('div', { className: 'hint' }, '"values" writes the number where the line meets each series: the Y value beside a vertical line, the X value above a horizontal one (worked out between the two nearest samples). ' +
            '"in legend" makes the legend show the values at that X whenever the cursor is off the plot, and in saved images. ' +
            'Mark in the toolbar adds a vertical line with a click on the plot; a click on the line removes it.')
    ];
    function showTab() {
        $('b-undo').disabled = !undo.length;
        $('tabs').replaceChildren(...Object.keys(TABS).sort().map((name) =>
            el('button', { className: name === tab ? 'on' : '', onclick: () => ((tab = name), showTab()) }, name)));
        $('dialog-body').replaceChildren(...TABS[tab]().flat(3).filter(Boolean));
    }
    const sendFiles = (paths) => vscode.postMessage({ type: 'files', paths });

    // ---------------------------------------------------------------- toolbar and messages

    let statusTimer;
    function status(msg) {
        $('status').textContent = msg;
        clearTimeout(statusTimer);
        statusTimer = setTimeout(() => ($('status').textContent = ''), 4000);
    }
    $('b-options').onclick = () => (($('dialog').hidden = false), showTab());
    $('b-close').onclick = $('b-done').onclick = () => ($('dialog').hidden = true);
    $('dialog').addEventListener('click', (e) => {
        if (e.target === $('dialog')) {
            $('dialog').hidden = true; // click outside the box closes it
        }
    });
    $('b-reset').onclick = () => {
        opt = baseOptions(opt.preset); // the preset this file uses, else your default, else the automatic plot
        view = null;
        sendFiles([]);
    };
    $('b-default').onclick = () => vscode.postMessage({ type: 'presetSave', name: 'Default', preset: toPreset() });
    $('b-preset-save').onclick = () => vscode.postMessage({ type: 'presetSave', preset: toPreset() });
    $('b-preset-load').onclick = () => vscode.postMessage({ type: 'presetLoad' });
    $('b-undo').onclick = $('b-undo2').onclick = () => undoLast();
    $('b-mark').onclick = () => {
        marking = !marking;
        $('b-mark').classList.toggle('on', marking);
        $('mark-label').textContent = marking ? 'Mark on' : 'Mark off';
        document.body.classList.toggle('marking', marking);
        $('b-view').classList.toggle('on', marking || live); // the closed menu still shows that something is switched on
        status(marking ? 'Mark is on: click on the plot to mark an X value.' : '');
    };
    $('b-clear').onclick = () => {
        opt.lines = [];
        changed(!$('dialog').hidden);
    };
    // The two toolbar menus: open under their button, close on any click.
    document.querySelectorAll('.menu').forEach((menu) => {
        const [button, list] = menu.children;
        button.addEventListener('click', (e) => {
            e.stopPropagation();
            const open = list.hidden;
            document.querySelectorAll('.menu-list').forEach((l) => (l.hidden = true));
            if (open) {
                const r = button.getBoundingClientRect();
                list.hidden = false;
                list.style.top = r.bottom + 2 + 'px';
                list.style.left = Math.max(2, Math.min(r.left, innerWidth - list.offsetWidth - 2)) + 'px';
            }
        });
    });
    window.addEventListener('click', () => document.querySelectorAll('.menu-list').forEach((l) => (l.hidden = true)));
    window.addEventListener('blur', () => document.querySelectorAll('.menu-list').forEach((l) => (l.hidden = true)));
    $('b-theme').onclick = () => {
        themeSetting = theme() === 'light' ? 'dark' : 'light';
        render();
        vscode.postMessage({ type: 'theme', theme: themeSetting }); // stored for all plots
    };
    $('b-png').onclick = async () => vscode.postMessage({ type: 'png', data: (await exportCanvas()).toDataURL('image/png') });
    $('b-copy').onclick = async () => {
        try {
            const blob = await new Promise(async (r) => (await exportCanvas()).toBlob(r, 'image/png'));
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
            status('Copied');
        } catch (err) {
            vscode.postMessage({ type: 'error', text: 'Could not copy the image: ' + err.message });
        }
    };
    $('b-refresh').onclick = () => {
        view = null; // also back to the full range after zooming
        sendFiles(opt ? opt.files : []);
    };
    $('b-live').onclick = () => {
        live = !live;
        $('b-live').classList.toggle('on', live);
        $('b-view').classList.toggle('on', marking || live);
        $('live-label').textContent = live ? 'Live on' : 'Live off';
        vscode.postMessage({ type: 'live', on: live });
    };

    window.addEventListener('message', ({ data: m }) => {
        if (m.type === 'init') {
            themeSetting = m.theme;
            saved = m.saved;
            presets = m.presets || {};
            sendFiles((saved && saved.files) || []);
        } else if (m.type === 'data') {
            files = m.files.map((f) => ({ ...f, table: parseTable(f.text) }));
            const first = !opt;
            opt = opt || (saved ? JSON.parse(JSON.stringify(saved)) : null) || baseOptions();
            validate();
            if (first) {
                lastSaved = JSON.stringify(opt); // opening a file writes nothing
            }
            track(first || undoing);
            undoing = false;
            $('rows').textContent = main().rows + ' rows';
            render();
            if (!$('dialog').hidden) {
                showTab();
            }
        } else if (m.type === 'picked') {
            sendFiles([...opt.files, m.path]);
        } else if (m.type === 'theme') {
            themeSetting = m.theme;
            render();
        } else if (m.type === 'presets') {
            presets = m.presets || {};
        } else if (m.type === 'preset') {
            applyPreset(m.name);
        } else if (m.type === 'status') {
            status(m.text);
        }
    });
    window.dataPlotter = { get opt() { return opt; }, get charts() { return charts; }, exportCanvas, parseTable, fmt, toPreset, get presets() { return presets; }, valueAt, crossings, get undo() { return undo; }, get redo() { return redo; }, get view() { return view; } }; // for tests
    vscode.postMessage({ type: 'ready' });
})();
