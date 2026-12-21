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
    let hover = null; // the subplot the mouse is over
    let dragChart = null; // the subplot a drag started on
    let markDown = null; // where the mouse went down, to tell a click from a zoom drag
    let marking = false; // "Mark" in the toolbar: a click on the plot pins a vertical line there
    let tab = 'Data';
    let presets = {}; // named sets of options kept by VS Code for every folder; 'Default' is what new files start from
    let lastSaved = ''; // opt as last written to the workspace
    let undo = []; // earlier states of opt, as JSON
    let redo = []; // states taken back with Undo
    let snap = ''; // opt as it was after the last change

    // ---------------------------------------------------------------- data

    /**
     * Text of a CSV / TSV / whitespace-separated file -> numeric columns. Columns without any number are dropped.
     * Skipped: comment lines (#, %, and the @ / & lines of GROMACS .xvg files), and lines of notes above the table
     * such as the "Device: …" block a data logger writes. Column names come from a header row, a commented header
     * (numpy.savetxt writes "# a,b,c") or the .xvg legends.
     */
    function parseTable(text) {
        const all = text.split(/\r?\n/).filter((l) => l.trim() !== '');
        const comments = all.filter((l) => /^\s*[#%]/.test(l)).map((l) => l.replace(/^\s*[#%]+\s*/, ''));
        const xvg = all.filter((l) => /^\s*@/.test(l));
        let lines = all.filter((l) => !/^\s*[#%@&]/.test(l));
        if (!lines.length) {
            return { names: [], cols: [], rows: 0 };
        }
        const probe = lines[Math.max(lines.length >> 1, Math.min(1, lines.length - 1))]; // a line from the middle: the top may be notes
        const delim = [',', '\t', ';'].sort((a, b) => probe.split(b).length - probe.split(a).length)[0];
        const split = probe.includes(delim)
            ? (l) => l.split(delim).map((c) => c.trim().replace(/^"(.*)"$/, '$1'))
            : (l) => l.trim().split(/\s+/);
        const isNum = (c) => c !== '' && !isNaN(Number(c));
        const fields = split(probe).length;
        // Notes above the table: leading lines with a different number of fields than the table itself.
        let start = 0;
        while (start < lines.length - 1 && start < 500 && split(lines[start]).length !== fields) {
            start++;
        }
        lines = lines.slice(split(lines[start]).length === fields ? start : 0);
        let header = null;
        if (!split(lines[0]).some(isNum)) {
            header = split(lines.shift());
            while (lines.length > 1 && !split(lines[0]).some(isNum)) {
                lines.shift(); // a second header row, e.g. units
            }
        }
        const width = Math.max(split(lines[0] || '').length, header ? header.length : 0);
        if (!header) {
            // the last comment that names exactly as many columns as there are
            header = comments.map(split).filter((c) => c.length === width && !c.every(isNum)).pop() || [];
            const quoted = (re) => xvg.map((l) => re.exec(l)).filter(Boolean);
            quoted(/^\s*@\s*xaxis\s+label\s+"(.*)"/).forEach((m) => (header[0] = header[0] || m[1]));
            quoted(/^\s*@\s*s(\d+)\s+legend\s+"(.*)"/).forEach((m) => (header[+m[1] + 1] = header[+m[1] + 1] || m[2]));
        }
        const raw = Array.from({ length: width }, () => new Float64Array(lines.length));
        for (let r = 0; r < lines.length; r++) {
            const cells = split(lines[r]);
            for (let c = 0; c < width; c++) {
                const v = cells[c];
                raw[c][r] = v === undefined || v === '' ? NaN : Number(v);
            }
        }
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
    function xOf(f, key = opt.x) {
        const t = files[f].table;
        if (key !== ROW) {
            if (f === 0 && computed[key]) {
                return computed[key];
            }
            const i = t.names.indexOf(key);
            if (i >= 0 || t.cols.length) {
                return t.cols[Math.max(i, 0)];
            }
        }
        return Float64Array.from({ length: t.rows }, (_, i) => i);
    }

    // ---------------------------------------------------------------- computed columns
    // A formula is worked out row by row: `position * 2`, `sqrt(a**2 + b**2)`, `where(x > 0, x, 0)`.
    // On top of that, the functions in FUNCS take whole columns, so `y / max(y)` or `gradient(y, x)` work too.
    // Names and behaviour follow numpy wherever numpy has the function.
    // A name followed by "(" is a function, without it a column, so a column may be called `max` or `log`.

    const finite = (a) => Array.prototype.filter.call(a, (v) => v === v);
    const total = (a) => finite(a).reduce((s, v) => s + v, 0);
    const mean = (a) => total(a) / finite(a).length;
    const least = (a) => finite(a).reduce((m, v) => (v < m ? v : m), Infinity);
    const most = (a) => finite(a).reduce((m, v) => (v > m ? v : m), -Infinity);
    /** Column functions. Gaps (empty cells) are skipped by the ones that give a single number. */
    const FUNCS = {
        sum: total,
        mean,
        average: mean,
        min: least,
        max: most,
        std: (a) => {
            const m = mean(a);
            return Math.sqrt(mean(a.map((v) => (v - m) ** 2)));
        },
        median: (a) => {
            const f = finite(a).sort((p, q) => p - q);
            return f.length % 2 ? f[f.length >> 1] : (f[f.length / 2 - 1] + f[f.length / 2]) / 2;
        },
        norm: (a) => Math.sqrt(total(a.map((v) => v * v))), // length of the column as a vector, as numpy.linalg.norm
        normalize: (a) => {
            const lo = least(a);
            const span = most(a) - lo;
            return a.map((v) => (v - lo) / span); // 0 … 1
        },
        cumsum: (a) => {
            let s = 0;
            return a.map((v) => (v === v ? (s += v) : NaN));
        },
        diff: (a) => a.map((v, i) => (i ? v - a[i - 1] : NaN)),
        shift: (a, k = 1) => a.map((_, i) => a[i - Math.round(k)] ?? NaN),
        /** Average over n neighbouring rows, centred; fewer at the two ends. */
        smooth: (a, n = 5) => {
            const half = Math.max(Math.floor(n / 2), 0);
            const sums = new Float64Array(a.length + 1);
            const counts = new Float64Array(a.length + 1);
            a.forEach((v, i) => {
                sums[i + 1] = sums[i] + (v === v ? v : 0);
                counts[i + 1] = counts[i] + (v === v ? 1 : 0);
            });
            return a.map((_, i) => {
                const lo = Math.max(i - half, 0);
                const hi = Math.min(i + half + 1, a.length);
                return (sums[hi] - sums[lo]) / (counts[hi] - counts[lo]);
            });
        },
        /** dy/dx exactly as numpy.gradient(y, x): second order inside, also for uneven spacing; one-sided at the two ends. */
        gradient: (y, x) =>
            y.map((_, i) => {
                if (i === 0 || i === y.length - 1) {
                    const j = i ? i - 1 : Math.min(1, y.length - 1);
                    return (y[j] - y[i]) / (x[j] - x[i]);
                }
                const before = x[i] - x[i - 1];
                const after = x[i + 1] - x[i];
                return (before * before * y[i + 1] + (after * after - before * before) * y[i] - after * after * y[i - 1]) / (before * after * (before + after));
            }),
        /** Running integral of y over x by the trapezium rule, starting at 0. */
        integral: (y, x) => {
            let s = 0;
            return y.map((v, i) => {
                const step = i ? ((v + y[i - 1]) / 2) * (x[i] - x[i - 1]) : 0;
                return step === step ? (s += step) : NaN;
            });
        }
    };
    /** What a formula can use row by row, under numpy's names. */
    const SCALAR = {
        pi: Math.PI, e: Math.E,
        sin: Math.sin, cos: Math.cos, tan: Math.tan, arcsin: Math.asin, arccos: Math.acos, arctan: Math.atan, arctan2: Math.atan2,
        sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh, arcsinh: Math.asinh, arccosh: Math.acosh, arctanh: Math.atanh,
        exp: Math.exp, expm1: Math.expm1, log: Math.log, log10: Math.log10, log2: Math.log2, log1p: Math.log1p,
        sqrt: Math.sqrt, cbrt: Math.cbrt, power: Math.pow, hypot: Math.hypot,
        abs: Math.abs, sign: Math.sign, floor: Math.floor, ceil: Math.ceil, trunc: Math.trunc,
        degrees: (x) => (x * 180) / Math.PI, radians: (x) => (x * Math.PI) / 180,
        min: Math.min, max: Math.max,
        mod: (a, b) => a - b * Math.floor(a / b), // the sign of b, as in Python; the % operator keeps the sign of a
        where: (test, a, b) => (test ? a : b),
        /** Halves go to the even neighbour, as numpy does: round(2.5) is 2. A second value gives decimals. */
        round: (x, places = 0) => {
            const f = Math.pow(10, places);
            const r = Math.round(x * f);
            return (Math.abs((x * f) % 1) === 0.5 && r % 2 ? r - 1 : r) / f;
        }
    };
    const SCALARS = Object.keys(SCALAR).join(',');

    /** Index of the ")" that closes the "(" just before position i. */
    function closeParen(s, i) {
        for (let depth = 1; i < s.length; i++) {
            const ch = s[i];
            if (ch === '"' || ch === "'" || ch === '`') {
                for (i++; i < s.length && s[i] !== ch; i++) {
                    s[i] === '\\' && i++;
                }
            } else if ('([{'.includes(ch)) {
                depth++;
            } else if (')]}'.includes(ch) && --depth === 0) {
                return i;
            }
        }
        throw new Error('a bracket is not closed');
    }
    /** "a, f(b, c), d" -> ["a", "f(b, c)", "d"] */
    function splitArgs(s) {
        const args = [];
        let start = 0;
        let depth = 0;
        for (let i = 0; i < s.length; i++) {
            const ch = s[i];
            if (ch === '"' || ch === "'" || ch === '`') {
                for (i++; i < s.length && s[i] !== ch; i++) {
                    s[i] === '\\' && i++;
                }
            } else if ('([{'.includes(ch)) {
                depth++;
            } else if (')]}'.includes(ch)) {
                depth--;
            } else if (ch === ',' && !depth) {
                args.push(s.slice(start, i).trim());
                start = i + 1;
            }
        }
        args.push(s.slice(start).trim());
        return args.length === 1 && !args[0] ? [] : args;
    }
    /** A column of the main file, or "file.csv::name" of another file read at the main file's X values. */
    function lookup(key, ctx) {
        if (key in ctx.C) {
            return ctx.C[key];
        }
        const [fname, cname] = String(key).split(SEP);
        const f = files.findIndex((file, i) => i > 0 && file.name === fname);
        const c = f > 0 ? files[f].table.names.indexOf(cname) : -1;
        if (c < 0) {
            throw new Error('there is no column "' + key + '"');
        }
        // the other file rarely has the same samples: take its value at each X of this file, on the straight line between its two nearest samples
        const [xs, ys] = tableFor(f, [files[f].table.cols[c]]);
        return Float64Array.from(ctx.x, (x) => valueAt(xs, ys, x, false) ?? NaN);
    }
    /** Work out one whole-column function call; gives a column or a single number. */
    function callFunction(name, args, ctx) {
        const column = (a) => evaluate(a, ctx);
        const number = (a) => evaluate(a, ctx)[0];
        if (!args.length || args.some((a) => !a)) {
            throw new Error(name + '() needs ' + (name === 'linspace' ? 'a start and an end' : 'a column') + ' inside the brackets');
        }
        if (name === 'col') {
            return lookup(new Function('return (' + args[0] + ')')(), ctx);
        }
        if (name === 'linspace') {
            const [a, b] = [number(args[0]), number(args[1] ?? args[0])];
            return Float64Array.from({ length: ctx.n }, (_, i) => a + ((b - a) * i) / Math.max(ctx.n - 1, 1));
        }
        if (name === 'gradient' || name === 'integral') {
            return FUNCS[name](column(args[0]), args[1] ? column(args[1]) : ctx.x);
        }
        return FUNCS[name](column(args[0]), args[1] === undefined ? undefined : number(args[1]));
    }
    /** The formula as JavaScript for one row $i: columns become $C[name][$i], whole-column calls become ready-made values in $T. */
    function rewrite(expr, ctx) {
        const token = /(["'`])(?:\\.|(?!\1)[^\\])*\1|[A-Za-z_$][\w$]*|\d[\w.]*/g; // a string, a name, or a number
        let out = '';
        let last = 0;
        for (let m; (m = token.exec(expr)); ) {
            const name = m[0];
            if (m[1] || /^\d/.test(name) || expr[m.index - 1] === '.') {
                continue;
            }
            const call = /^\s*\(/.exec(expr.slice(token.lastIndex));
            let put = null;
            if (call) {
                const open = token.lastIndex + call[0].length;
                const close = closeParen(expr, open);
                const args = splitArgs(expr.slice(open, close));
                // min(a, b) and max(a, b) stay the ordinary "smaller / larger of these"; with one column they span it
                if (name === 'col' || name === 'linspace' || (name in FUNCS && !((name === 'min' || name === 'max') && args.length > 1))) {
                    const value = callFunction(name, args, ctx);
                    put = '$T[' + (ctx.T.push(value) - 1) + ']' + (typeof value === 'number' ? '' : '[$i]');
                    token.lastIndex = close + 1;
                }
            } else if (name in ctx.C) {
                put = '$C[' + JSON.stringify(name) + '][$i]';
            } else if (name === 'row') {
                put = '$i';
            }
            if (put !== null) {
                out += expr.slice(last, m.index) + put;
                last = token.lastIndex;
            }
        }
        return out + expr.slice(last);
    }
    /** A formula -> one value per row of the main file. */
    function evaluate(expr, ctx) {
        const bare = expr.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '""'); // without the text inside quotes
        if (bare.includes('^')) {
            throw new Error('write ** for "to the power of", not ^');
        }
        if (bare.includes('//')) {
            throw new Error('write floor(a / b), not a // b');
        }
        const own = { ...ctx, T: [] };
        const out = new Float64Array(ctx.n);
        new Function('$C', '$T', '$n', '$out', '$F', 'const {' + SCALARS + '} = $F; for (let $i = 0; $i < $n; $i++) { $out[$i] = (' + rewrite(expr, own) + '); }')(ctx.C, own.T, ctx.n, out, SCALAR);
        return out;
    }
    /** Evaluate opt.computed over the main file, in order, so a formula can use the computed columns above it. */
    function runComputed() {
        computed = {};
        let error = '';
        const t = main();
        for (const { name, expr } of opt.computed) {
            if (!name || !expr) {
                continue;
            }
            const C = Object.create(null);
            t.names.forEach((n, i) => (C[n] = t.cols[i]));
            Object.assign(C, computed);
            try {
                if (name in C) {
                    throw new Error('there is already a column with this name');
                }
                computed[name] = evaluate(expr, { C, n: t.rows, x: xOf(0) });
            } catch (err) {
                const unknown = /^(\S+) is not (defined|a function)/.exec(err.message);
                error = name + ': ' + (unknown ? '"' + unknown[1] + '" is not a column or a function here' : err.message);
            }
        }
        $('dialog-error').textContent = error;
    }

    /** [x, y1, y2…] of one file for uPlot: x ascending, gaps as null. */
    function tableFor(f, ys, xKey) {
        const x = xOf(f, xKey);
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
        opt.groups.forEach((g) => {
            g.keys = (g.keys || []).filter((k) => opt.y.includes(k));
            if (g.x && g.x !== ROW && !mainNames().includes(g.x)) {
                delete g.x;
            }
        });
        opt.lines = (opt.lines || []).filter((l) => l && l.col);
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
        const general = u.ownX ? {} : opt; // the range in the Axes tab belongs to the main X axis
        let lo = u.panel.xMin ?? general.xMin ?? d[0];
        let hi = u.panel.xMax ?? general.xMax ?? d[d.length - 1];
        if (!(hi > lo)) {
            lo = (lo ?? 0) - 1;
            hi = lo + 2;
        }
        return [lo, hi];
    }
    /** Put every chart at the zoomed range, or at the home range. */
    function applyView(list) {
        list.forEach((u) => {
            const home = homeX(u);
            // subplots on the main X axis share the same values; one with its own X axis gets the same proportion of its range
            const [lo, hi] = !view ? home : u.ownX || view.min == null ? view.fx.map((f) => lerp(home, f, opt.xLog)) : [view.min, view.max];
            u.xr = [lo, hi];
            u.setScale('x', { min: lo, max: hi }); // uPlot then works out Y again, through each chart's yRange
        });
    }
    // Positions inside a range as a fraction 0…1, measured on a log axis in decades.
    const toScale = (v, log) => (log ? Math.log10(v) : v);
    const lerp = ([a, b], f, log) => {
        const v = toScale(a, log) + f * (toScale(b, log) - toScale(a, log));
        return log ? Math.pow(10, v) : v;
    };
    const frac = ([a, b], v, log) => (toScale(v, log) - toScale(a, log)) / (toScale(b, log) - toScale(a, log));
    /**
     * Zoom every subplot: `u` shows x0…x1, and (after a box drag) the part `fy` of its Y range.
     * view = { min, max: the X range for subplots on the main axis; fx, fy: the same as fractions of the full range }.
     */
    function zoomTo(u, x0, x1, fy) {
        const fx = [frac(homeX(u), x0, opt.xLog), frac(homeX(u), x1, opt.xLog)];
        const lead = u.ownX ? charts.find((c) => !c.ownX) : u;
        const abs = !lead ? [] : lead === u ? [x0, x1] : fx.map((f) => lerp(homeX(lead), f, opt.xLog));
        fy = fy || (view && view.fy) || null;
        const whole = (f) => !f || (Math.abs(f[0]) < 1e-9 && Math.abs(f[1] - 1) < 1e-9);
        view = whole(fx) && whole(fy) ? null : { min: abs[0], max: abs[1], fx, fy };
        applyView(charts);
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
    const xName = (key = opt.x) => (key === ROW ? 'index' : key);
    // A line is "column = value". On a subplot whose X axis is that column it is vertical, where the column is
    // plotted it is horizontal, elsewhere it is not drawn. ANY_Y stands for "whatever is on the Y axis".
    const ANY_Y = '#y';
    const lineAxis = (u, l) => (l.col === u.xKey ? 'x' : l.col === ANY_Y || u.keys.includes(l.col) ? 'y' : null);
    const pinnedFor = (xKey) => (opt.legend ? opt.lines.find((l) => l.col === xKey && l.legend && l.value != null) : null);

    /** The lines from the Lines tab, drawn over a finished plot, with the values where they meet each series. */
    function drawLines(u) {
        const lines = opt.lines.filter((l) => l.value != null && lineAxis(u, l));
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
            if (lineAxis(u, line) === 'x') {
                const px = Math.round(u.valToPos(v, 'x', true));
                if (!inside(px, b.left, right)) {
                    continue;
                }
                const flip = px > right - 90 * s;
                rule(px, b.top, px, b.top + b.height, color);
                handle(line, (px - b.left) / s, b.height / s - 9);
                tag(line.label || xName(u.xKey) + ' = ' + fmt(v, d), px + (flip ? -5 : 5) * s, b.top + 3 * s, color, flip ? 'right' : 'left', 'top');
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
                tag(line.label || (line.col === ANY_Y ? 'y' : labelOf(line.col)) + ' = ' + fmt(v, d), right - 4 * s, py - 3 * s, color, 'right', 'bottom');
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
        const pin = pinnedFor(u.xKey);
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
    const BOX_DRAG = 50; // pixels a drag must move up or down before it selects a box instead of an X range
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
        const xKey = panel.x || opt.x;
        const ownX = xKey !== opt.x; // this subplot has an X axis of its own
        const tables = [...byFile.entries()].map(([f, list]) => tableFor(f, list.map((s) => s.y), xKey));
        const data = tables.length === 1 ? tables[0] : uPlot.join(tables); // different files: merged on X, gaps where a file has no sample
        const axisColor = opt.axisColor || t.axis;
        const d = digits();
        const value = (u, v) => fmt(v, d);
        const axis = (label) => ({
            label, stroke: axisColor, values: tickValues, font: `${12 * K}px system-ui, sans-serif`, labelFont: `600 ${12 * K}px system-ui, sans-serif`,
            size: 50 * K, labelSize: 30 * K, gap: 5 * K,
            grid: { show: opt.grid, stroke: t.grid, width: K }, ticks: { stroke: axisColor, width: K, size: 10 * K }
        });
        const yHome = (min, max) => {
            const auto = min == null ? [0, 1] : opt.yLog ? uPlot.rangeLog(min, max, 10, true) : uPlot.rangeNum(min, max, 0.1, true);
            return [panel.yMin ?? opt.yMin ?? auto[0], panel.yMax ?? opt.yMax ?? auto[1]];
        };
        let all = null; // smallest and largest Y in the whole file, found when first needed
        const fullY = () => {
            if (!all) {
                let lo = Infinity;
                let hi = -Infinity;
                for (let s = 1; s < data.length; s++) {
                    for (const v of data[s]) {
                        if (v != null && v === v) {
                            v < lo && (lo = v);
                            v > hi && (hi = v);
                        }
                    }
                }
                all = lo <= hi ? [lo, hi] : [null, null];
            }
            return all;
        };
        /**
         * Smallest and largest Y between x0 and x1, counting one sample beyond each end: the line is drawn on to
         * those two samples, so Y has to make room for them or the curve would run into the edge of the plot.
         */
        const viewY = (x0, x1) => {
            const xs = data[0];
            let i0 = 0;
            let i1 = xs.length - 1;
            while (i0 < i1 && xs[i0 + 1] < x0) i0++; // the last sample before the view (data is in X order)
            while (i1 > i0 && xs[i1 - 1] > x1) i1--; // the first sample after it
            let lo = Infinity;
            let hi = -Infinity;
            for (let s = 1; s < data.length; s++) {
                const ys = data[s];
                let a = i0;
                let b = i1;
                while (a > 0 && ys[a] == null) a--; // a series with gaps: on to its own nearest sample
                while (b < ys.length - 1 && ys[b] == null) b++;
                for (let i = a; i <= b; i++) {
                    const v = ys[i];
                    if (v != null && v === v) {
                        v < lo && (lo = v);
                        v > hi && (hi = v);
                    }
                }
            }
            return lo <= hi ? [lo, hi] : [null, null];
        };
        // Y follows the data in view. After a box zoom it is a fixed part of the full Y range instead.
        const yRange = (u, min, max) =>
            view && view.fy ? view.fy.map((f) => lerp(yHome(...fullY()), f, opt.yLog)) : view && u.xr ? yHome(...viewY(...u.xr)) : yHome(min, max);
        const yName = panel.yLabel || opt.yLabel || (ordered.length <= 3 ? ordered.map((s) => labelOf(s.key)).join(', ') : '');
        const labelChars = Math.max(xName(xKey).length, ...ordered.map((s) => labelOf(s.key).length));
        const values = !!pinnedFor(xKey) || (opt.liveLegend && !still); // does the legend carry numbers?
        const valChars = values ? Math.max(d + 7, 12) + 1 : 0;
        host.style.setProperty('--val', valChars + 'ch');
        host.style.setProperty('--cell', Math.min(labelChars, 40) + valChars + 7 + 'ch');
        const colors = ordered.map((s) => colorOf(s.key));

        const u = new uPlot(
            {
                width, height,
                title: panel.title || undefined,
                series: [
                    { label: xName(xKey), value },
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
                axes: [{ ...axis(panel.xLabel || (!ownX && opt.xLabel) || xName(xKey)), space: 50 * K }, { ...axis(yName), size: (self, vals) => (vals ? Math.max(...vals.map((v) => v.length), 3) * 7.5 + 30 : 50) * K, space: 30 * K }],
                scales: { x: { time: false, distr: opt.xLog ? 3 : 1 }, y: { distr: opt.yLog ? 3 : 1, range: yRange } },
                legend: { show: opt.legend, live: values },
                cursor: {
                    show: opt.cursor && !still,
                    // a sideways drag selects an X range; one that also moves this far up or down selects a box
                    drag: { x: true, y: true, uni: BOX_DRAG, setScale: false },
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
                    setCursor: [
                        (self) => {
                            // the other subplots show their cursor at the same place across and down, whatever their ranges or X axes
                            if (hover !== self) {
                                return;
                            }
                            const { left, top } = self.cursor;
                            const { clientWidth: w, clientHeight: h } = self.over;
                            charts.forEach((c) => c !== self && c.setCursor(left < 0 ? { left: -10, top: -10 } : { left: (left / w) * c.over.clientWidth, top: (top / h) * c.over.clientHeight }));
                        }
                    ],
                    setSelect: [
                        (self) => {
                            // the end of a drag: zoom to the selection ourselves, so every subplot follows
                            const { left, top, width, height } = self.select;
                            if (dragChart !== self || !charts.includes(self) || !(width > 0 || height > 0)) { // (not a plot that was redrawn mid-drag)
                                return;
                            }
                            dragChart = null;
                            setTimeout(() => charts.forEach((c) => c.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false)), 0);
                            const boxed = height < self.over.clientHeight - 1;
                            const fy = boxed ? [top + height, top].map((p) => frac(yHome(...fullY()), self.posToVal(p, 'y'), opt.yLog)) : null;
                            zoomTo(self, self.posToVal(left, 'x'), self.posToVal(left + width, 'x'), fy);
                        }
                    ]
                }
            },
            data,
            host
        );
        u.panel = panel;
        u.ownX = ownX;
        u.xKey = xKey;
        u.keys = ordered.map((s) => s.key);
        u.K = K;
        u.colors = [null, ...colors];
        u.span = tables.length > 1;
        u.still = still;
        if (!still) {
            // "Mark" in the toolbar: a click (not a drag) pins a vertical line at the sample under the cursor; a click on a line removes it
            u.over.addEventListener('mouseenter', () => (hover = u));
            u.over.addEventListener('mouseleave', () => hover === u && (hover = null)); // after uPlot's own handler has hidden the cursors
            u.over.addEventListener('mousedown', (e) => {
                markDown = [e.clientX, e.clientY];
                dragChart = u;
            });
            // The wheel, or a pinch on a trackpad (which arrives as Ctrl+wheel), zooms X around the cursor.
            u.over.addEventListener('wheel', (e) => {
                e.preventDefault();
                const log = opt.xLog;
                const [lo, hi] = [u.scales.x.min, u.scales.x.max].map((v) => toScale(v, log));
                const [h0, h1] = homeX(u).map((v) => toScale(v, log));
                const box = u.over.getBoundingClientRect();
                const c = lo + ((e.clientX - box.left) / box.width) * (hi - lo);
                const k = Math.exp(e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)); // above 1 zooms out
                const a = Math.max(c - (c - lo) * k, h0); // never wider than the full range
                const b = Math.min(c + (hi - c) * k, h1);
                if (b - a > (h1 - h0) * 1e-9) {
                    zoomTo(u, ...[a, b].map((v) => (log ? Math.pow(10, v) : v)));
                }
            }, { passive: false });
            u.over.addEventListener('click', (e) => {
                const i = u.cursor.idx;
                if (!marking || i == null || !markDown || Math.abs(e.clientX - markDown[0]) + Math.abs(e.clientY - markDown[1]) > 4) {
                    return;
                }
                // A second click on the same sample (or on the line) takes the mark away again, so a double-click leaves none.
                const x = u.data[0][i];
                const near = opt.lines.findIndex((l) => l.col === xKey && l.value != null && (l.value === x || Math.abs(u.valToPos(l.value, 'x') - u.cursor.left) < 6));
                if (near >= 0) {
                    opt.lines.splice(near, 1);
                } else {
                    opt.lines.push({ col: xKey, value: x, values: true, legend: !opt.lines.some((l) => l.col === xKey && l.legend) });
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
        made.forEach(pinLegend);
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
     * The plot as a canvas, with title and legend: laid out as on screen, with 1 to 8 times its pixels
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
                const pin = pinnedFor(u.xKey);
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
        p.groups = opt.groups.map((g) => ({ ...g, keys: g.keys.map(pos).filter((i) => i >= 0), x: !g.x || g.x === ROW ? g.x : pos(g.x) }));
        p.lines = opt.lines.map((l) => ({ ...l, col: l.col === ROW || l.col === ANY_Y ? l.col : pos(l.col) })).filter((l) => l.col !== -1);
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
        o.groups = (p.groups || []).map((g) => ({ ...g, keys: at(g.keys), x: typeof g.x === 'number' ? names[g.x] : g.x }));
        o.lines = (p.lines || []).map((l) => ({ ...l, col: typeof l.col === 'number' ? names[l.col] : l.col })).filter((l) => l.col !== undefined);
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

    let helpOpen = false;
    const HELP = [
        ['Columns', [
            ['position', 'a column by its name'],
            ['col("my column")', 'a name with spaces or symbols'],
            ['col("other.csv::name")', 'a column of another added file']]],
        ['Row values', [
            ['row', 'row number, from 0'],
            ['linspace(0, 10)', 'evenly spaced from 0 to 10']]],
        ['Arithmetic', [
            ['+  -  *  /  %  **  ( )', ''],
            ['sin cos tan arcsin arccos arctan arctan2', ''],
            ['sinh cosh tanh arcsinh arccosh arctanh', ''],
            ['exp expm1 log log10 log2 log1p sqrt cbrt power hypot', ''],
            ['abs sign round floor ceil trunc degrees radians mod', ''],
            ['min(a, b)  max(a, b)  pi  e', '']]],
        ['One number from one column', [
            ['mean std sum min max median norm', 'e.g.  y - mean(y)']]],
        ['A value for every row', [
            ['normalize cumsum diff', ''],
            ['smooth(y, 20)  shift(y, 3)', 'average of 20 rows; moved down 3 rows'],
            ['gradient(y, x)  integral(y, x)', 'x is the X axis if left out']]],
        ['Condition', [
            ['where(x > 0, x, 0)', 'x where it is positive, otherwise 0']]]
    ];
    /** Change the name or formula of a computed column; one that starts working is ticked under Y at once. */
    function setComputed(c, key, value) {
        const worked = !!computed[c.name];
        const ticked = opt.y.includes(c.name);
        c[key] = value;
        validate();
        if ((ticked || !worked) && computed[c.name] && !opt.y.includes(c.name)) {
            opt.y.push(c.name);
        }
        changed(true);
    }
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
                        el('input', { type: 'text', value: c.name, placeholder: 'name', style: 'flex:0 0 14ch', onchange: (e) => setComputed(c, 'name', e.target.value.trim()) }),
                        '=',
                        el('input', { type: 'text', value: c.expr, placeholder: 'position * 2', onchange: (e) => setComputed(c, 'expr', e.target.value) }),
                        el('button', { title: 'Remove this column', onclick: () => (opt.computed.splice(i, 1), changed(true)) }, '✕'))),
                el('div', { className: 'row' }, el('button', { onclick: () => (opt.computed.push({ name: '', expr: '' }), showTab()) }, 'Add computed column')),
                el('details', { className: 'help', open: helpOpen, ontoggle: (e) => (helpOpen = e.target.open) },
                    el('summary', {}, 'What can I write in a formula?'),
                    el('table', {}, HELP.flatMap(([group, rows]) => [
                        el('tr', {}, el('th', { colSpan: 2 }, group)),
                        ...rows.map(([code, means]) => el('tr', {}, el('td', {}, el('code', {}, code)), el('td', {}, means)))
                    ])),
                    el('div', { className: 'hint' }, 'A computed column can also be chosen as the X axis. A name followed by ( is the function, without it the column. Functions behave as in numpy. Full details: ',
                        el('a', { href: 'https://github.com/harsh-patches/data-plotter#formulas' }, 'README on GitHub')),
                    files.length > 1
                        ? el('div', { className: 'hint' }, 'Columns of the other files: ',
                            files.slice(1).flatMap((f) => f.table.names.map((n) => el('code', {}, 'col("' + f.name + SEP + n + '") '))))
                        : null)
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
                                field('X axis', select(g.x || '', [['', 'as in the Data tab'], [ROW, 'Row index'], ...mainNames().map((n) => [n, n])], (v) => ((g.x = v || undefined), (view = null)))),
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
                    field('Image resolution', select(String(opt.imageScale || 2), [['1', '1×'], ['2', '2×'], ['4', '4×'], ['6', '6×'], ['8', '8×']], (v) => (opt.imageScale = Number(v))))),
                el('div', { className: 'hint' }, 'Times the size on screen, in pixels. Higher stays sharp when the image is enlarged or printed, and makes a bigger file.')
            ];
        }
    };
    TABS.Lines = () => {
        const xAxes = [opt.x, ...opt.groups.map((g) => g.x).filter(Boolean)]; // a line on one of these is vertical somewhere
        // only what is on a plot: the X axes in use, the ticked Y columns, and "any Y axis" (plus whatever a line already names)
        const used = [...new Set([...xAxes, ...opt.y, ...opt.lines.map((l) => l.col)])].filter((k) => k !== ANY_Y);
        const columns = [...used.map((k) => [k, k === ROW ? 'Row index' : k.replace(SEP, ': ')]), [ANY_Y, 'any Y axis']];
        return [
            opt.lines.map((l, i) =>
                el('div', { className: 'row' },
                    select(l.col, columns, (v) => ((l.col = v), delete l.legend), true),
                    '=',
                    number(l.value, (v) => (l.value = v), 'value'),
                    text(l.label, (v) => (l.label = v), 'label (optional)'),
                    colour(l.color || THEMES[theme()].mark, (v) => (l.color = v), 'Line colour'),
                    check('values', l.values, (on) => (l.values = on)),
                    Object.assign(check('in legend', l.legend, (on) => (opt.lines.forEach((o) => o.col === l.col && delete o.legend), on && (l.legend = true)), true),
                        { style: xAxes.includes(l.col) ? '' : 'visibility:hidden' }), // kept in place so the rows line up
                    el('button', { title: 'Remove this line', onclick: () => (opt.lines.splice(i, 1), changed(true)) }, '✕'))),
            el('div', { className: 'row' }, el('button', { onclick: () => (opt.lines.push({ col: opt.x, value: null, values: true }), showTab()) }, 'Add line')),
            el('div', { className: 'hint' }, 'A line marks one value of a column. It is drawn upright on a plot that has the column as its X axis, level on a plot that shows the column, and not at all elsewhere. ' +
                '"values" writes the number where the line meets each series (worked out between the two nearest samples). ' +
                '"in legend" makes the legend show the values at that X whenever the cursor is off the plot, and in saved images. ' +
                'Mark in the toolbar adds a line with a click on any plot; a click on the line removes it.')
        ];
    };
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
            sendFiles([...new Set([...opt.files, ...m.paths])]);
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
    window.dataPlotter = { get opt() { return opt; }, get charts() { return charts; }, exportCanvas, parseTable, fmt, toPreset, get computed() { return computed; }, runComputed, get presets() { return presets; }, valueAt, crossings, get undo() { return undo; }, get redo() { return redo; }, get view() { return view; } }; // for tests
    vscode.postMessage({ type: 'ready' });
})();
