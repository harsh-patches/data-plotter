# Data Plotter

Interactive plots of data files in VS Code, without a script. [Install from the Marketplace](https://marketplace.visualstudio.com/items?itemName=harsh-patches.data-plotter).

Reads `.csv`, `.tsv`, `.dat`, `.txt` and `.xvg`: comma, tab, semicolon or space separated, with or without a header, `#` and `%` comments.

![A noisy measurement, a smoothed computed column and a theory curve from a second file](https://raw.githubusercontent.com/harsh-patches/data-plotter/main/images/plot.png)

- **Presets**: store a full set of options under a name and apply it to other files. A preset holds columns by position, series styles, axes, subplots, lines and image resolution.
- **Defaults**: a file opens with the first column as X and the rest as Y. Any set of options can be saved as the default for new files. It is kept as a preset named Default, which can be replaced or deleted.
- **Every option in the GUI**: columns, labels, colours, ranges, log scales and subplots are changed interactively. Changes are saved per file, with undo and redo.
- **Several files**: add columns from other files to the same plot and use them in formulas. The files may have different sampling.
- **Values**: the cursor reads all series on all subplots. Marks and reference lines show intersection values, also in the exported image.
- **Zoom**: drag for X, box for X and Y, wheel or pinch. Applied to all subplots.
- **Computed columns**: formulas with numpy names and behaviour (`gradient`, `integral`, `smooth`, `mean`, …).
- **Export**: PNG file or clipboard, at 1× to 8× resolution.

## Quick start

1. Right-click a data file ▸ **Data Plotter: Plot File** (or `Ctrl+Alt+P` with the file open).
2. Drag to zoom, double-click to reset.
3. **Options** changes everything else.

![Stacked subplots with a mark and its values](https://raw.githubusercontent.com/harsh-patches/data-plotter/main/images/subplots.png)

![The Options dialog with a computed column and the formula sheet](https://raw.githubusercontent.com/harsh-patches/data-plotter/main/images/options.png)

The pictures show synthetic data.

## Reference

The rest of this page describes every feature.

## Open a plot

- Right-click a `.csv` / `.tsv` / `.dat` / `.txt` / `.xvg` file → **Data Plotter: Plot File**, or press `Ctrl+Alt+P` with the file open.
- Or **Open With… → Data Plotter Plot**.
- A plot is an editor tab like any other: **Split Right** and dragging it beside a file both work.
- To make a normal click on a CSV open the plot, run **Data Plotter: Open CSV Files as Plots by Default (toggle)** from the Command Palette. Run it again to go back.

## What gets plotted

- The first column is X, every other column is Y. A file with one column is plotted against its row index (from 0).
- Columns without numbers are ignored.
- Comma, tab, semicolon and space separated files work, with or without a header line (including the `# a,b,c` header `numpy.savetxt` writes). Columns without a header are named `col1`, `col2`, …
- Lines starting with `#` or `%` are comments. Lines of notes above the table (as data loggers write) and a second header row of units are skipped.
- GROMACS `.xvg` files: `@` lines are skipped and the axis label and legends become the column names.

## On the plot

| Action | Result |
|---|---|
| Move the mouse | Cursor line, a ring on each series, values in the legend. Other subplots show their cursor at the same place across and down |
| Drag sideways | Zoom into that X range (all subplots together) |
| Drag diagonally | Zoom into the box: X and Y. On subplots, each one zooms to the same proportion of its own Y range |
| Mouse wheel, or pinch on a trackpad | Zoom X in and out around the cursor |
| Double-click | Back to the full range |
| Click a legend entry | Hide / show that series |
| `Ctrl+Z` / `Ctrl+Y` (`Cmd` on a Mac) | Undo / redo the last change to the options, marks included |

## Toolbar

| Button | What it does |
|---|---|
| **Options** | The dialog described below |
| **View ▸ Live off / on** | Redraw automatically when the file changes (off by default) |
| **View ▸ Mark off / on** | While on, a click on the plot pins a vertical line at that sample and writes the values there. A second click on it removes it |
| **View ▸ Remove all marks and lines** | Clears every line. A single line is removed with the small ✕ at its foot, shown while the mouse is over the plot |
| **View ▸ Theme** | Light / dark for every plot; remembered in the setting `dataPlotter.theme` (`light`, `dark`, or `auto` to follow VS Code) |
| **View ▸ Undo** | Takes back the last change |
| **Refresh** | Reads the file again and returns to the full range |
| **Save ▸ Copy image** | The plot as an image on the clipboard |
| **Save ▸ Load preset…** | Applies a saved preset to this plot; the bin beside a preset deletes it |
| **Save ▸ Save as preset…** | Keeps the current options under a name, for other files. The list shows the presets you have: choose one to replace it, or type a new name |
| **Save ▸ Save image…** | The plot as a PNG file, with title and legend |

Images are laid out as on screen, with 1, 2, 4, 6 or 8 times its pixels (Options ▸ Layout ▸ Image resolution, 2× unless changed). Higher stays sharp when enlarged or printed and makes a bigger file; 8× of a large window takes a few seconds.

The View button is highlighted while Live or Mark is on. The number of rows is shown on the right.

## Options

Changes apply at once and are saved a moment later (see *Saved options*). **Undo** takes back the last change, **Save** and ✕ both close the dialog, **Reset to defaults** returns to the preset the file uses or to your default, and **Save as default** makes the current options the starting point for new files.

### Axes

- X and Y labels.
- Fixed X and Y range (empty = automatic).
- Log scale for X and for Y. Values of zero or below are not drawn.
- Number of digits shown on axes and in the legend. Very small or large numbers are written like `6.78e-10`.
- Axis colour, grid on / off.

### Data

- **X axis**: any column, or Row index.
- **Y columns**: tick the ones to draw; Select all / Select none.
- **Add columns from another file**: choose one or several files; their columns appear as extra Y choices. They are drawn against that file's own X values (its column with the same name as X, otherwise its first column), so the files need not have the same samples.
- **Computed columns**: a name and a formula. A column that works is plotted at once, and can also be chosen as the X axis. See *Formulas* below.

### Layout

- Title.
- **Subplots**: one plot, stacked, side by side, or grid. Subplots that do not fit side by side continue on the next row.
- **Groups**: each group is one subplot with its own series, X axis, title, X / Y labels and X / Y range. A subplot with a different X axis zooms by the same proportion as the others.
- Legend on / off, values under the cursor in the legend, cursor on / off.
- **Image resolution** for saved and copied images: 1×, 2×, 4×, 6× or 8× the size on screen.

### Lines

- A line marks one value of a column: `time = 5`, `position = 0.5`. It is drawn upright on a plot that has the column as its X axis, level on a plot that shows the column, and not at all elsewhere. **any Y axis** draws a level line on every plot.
- Optional label and colour.
- **values**: writes the number where the line meets each series. Between two samples the value is interpolated linearly.
- **in legend** (one line per X axis): the legend shows the values at that X whenever the cursor is off the plot, and in saved images.
- **View ▸ Mark** adds such a line with a click on any plot, for that plot's X axis.

### Series

For each Y column: colour, label, line width (default 2), opacity, and a marker at every sample (circle, square, triangle, diamond, cross, plus).

## Formulas

A formula is worked out for every row of the open file. In Options ▸ Data, **What can I write in a formula?** shows this list.

| Group | Write |
|---|---|
| Columns | `position` (by name), `col("my column")` (a name with spaces or symbols), `col("other.csv::name")` (a column of another added file) |
| Row values | `row` (row number from 0), `linspace(0, 10)` (evenly spaced from 0 to 10) |
| Arithmetic | `+ - * / %`, `**` for powers, brackets |
| | `sin cos tan arcsin arccos arctan arctan2 sinh cosh tanh arcsinh arccosh arctanh` |
| | `exp expm1 log log10 log2 log1p sqrt cbrt power hypot` |
| | `abs sign round floor ceil trunc degrees radians mod` |
| | `min(a, b)`, `max(a, b)`, `pi`, `e` |
| One number from one column | `mean std sum min max median norm` |
| A value for every row | `normalize cumsum diff smooth(y, 20) shift(y, 3) gradient(y, x) integral(y, x)` |
| Condition | `where(x > 0, x, 0)` |

Examples: `signal / max(signal)`, `position - mean(position)`, `gradient(position, time)`, `smooth(signal, 20)`, `exp(-time / 9)` for a theory curve, `row * 0.01` to make a time axis for a file that has none.

A name followed by `(` is the function; without it, it is the column. So a column may be called `max` or `log`: `max(max)` is the largest value of the column `max`. A column called `e` or `pi` likewise wins over the constant, which is then still available as `exp(1)` or `arccos(-1)`.

**Functions behave as in numpy.** `gradient` is `numpy.gradient`, `norm` is `numpy.linalg.norm`, `round` sends halves to the even number and takes decimals (`round(x, 2)`), `std` divides by the number of values, `log` is the natural logarithm, angles are in radians. Only these differ, or have no numpy function of that name:

| Function | Behaviour |
|---|---|
| Empty cells | Skipped by the functions that give one number, as numpy's `nanmean`, `nansum`, … do. Elsewhere the result is empty in that row (for `diff` and `gradient` also in the rows next to it); `smooth` averages over it |
| `diff(y)` | Keeps the column's length: the first row is empty (numpy returns one value fewer) |
| `linspace(a, b)` | The number of values is always the file's number of rows |
| `%` | Keeps the sign of the left side for negative numbers; `mod(a, b)` gives Python's result |
| `^` and `//` | Not available: write `**` and `floor(a / b)` |
| `normalize(y)` | `(y - min) / (max - min)`: the column scaled to 0 … 1 |
| `smooth(y, n)` | Centred moving average, as pandas `rolling(n, center=True, min_periods=1).mean()`; an even `n` uses `n + 1` rows |
| `shift(y, n)` | As pandas `shift`: moved down `n` rows, the first `n` empty |
| `integral(y, x)` | Running integral by the trapezium rule from 0, as scipy `cumulative_trapezoid(y, x, initial=0)` |
| `gradient(y)`, `integral(y)` | Without `x`, the plot's X axis is used |
| `min(a, b)`, `max(a, b)` | With several values: the smaller or larger, row by row (numpy's `minimum`, `maximum`) |
| `col("other.csv::name")` | Read at the open file's X values; between the other file's samples the value comes from the straight line joining them, outside its range the result is empty |

A formula can use the computed columns listed above it.

## Saved options

Every change to a plot's options (marks included) is written to `.vscode/data-plotter.json` in the workspace folder, keyed by the file's path inside that folder, so `run.csv` and `sub/run.csv` keep separate options. They are applied the next time that file is plotted. Opening a plot writes nothing, and without an open folder nothing is saved.

## Presets

A preset is a named set of options you can apply to any file. Presets are kept in one file in your home folder, `~/.data-plotter/presets.json` (on Windows `C:\Users\<you>\.data-plotter\presets.json`), so they are available in every folder and can be backed up or copied to another computer.

- Columns are remembered by position: what you set for the 2nd column applies to the 2nd column of the next file, whatever it is called. That includes a label you typed.
- Columns the preset does not cover are plotted with default style; columns the file does not have are skipped. If you had ticked the X column as a Y column too, it stays ticked.
- Columns added from other files and computed columns are not part of a preset.
- A preset named **Default** (made with **Save as default** in Options) is what files without saved options start from. Delete it from the **Load preset…** list to go back to the automatic plot.
- Loading a preset replaces the plot's options and can be undone with `Ctrl+Z`.

## Develop

There is nothing to compile. Open this folder in VS Code and press `F5` to try your changes.

To make an installable `.vsix` (needs Node.js):

```bash
npx @vscode/vsce package
```

- `extension.js` — reads files, watches them for Live, stores options and the theme.
- `media/plot.js` — parsing, drawing (uPlot), the Options dialog, PNG export.
- `media/plot.html`, `media/plot.css` — the page.

## Credits

Inspired by [VSPlotter](https://gitlab.com/rafyarvelo/vsplotter) by Rafy Arvelo.

Plots are drawn with [uPlot](https://github.com/leeoniya/uPlot) (MIT). Toolbar icons are [Codicons](https://github.com/microsoft/vscode-codicons) by Microsoft (CC BY 4.0). Licence texts are in `THIRD-PARTY-NOTICES.md`. The extension icon is original to this project.
