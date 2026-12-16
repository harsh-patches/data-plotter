# Data Plotter

Open a CSV file as a plot in VS Code. Small on purpose: plain JavaScript, no build step, no dependencies to install.

## Open a plot

- Right-click a `.csv` / `.tsv` / `.dat` / `.txt` file → **Data Plotter: Plot File**, or press `Ctrl+Alt+P` with the file open.
- Or **Open With… → Data Plotter Plot**.
- To make a normal click on a CSV open the plot, run **Data Plotter: Open CSV Files as Plots by Default (toggle)** from the Command Palette. Run it again to go back.

## What gets plotted

- The first column is X, every other column is Y. A file with one column is plotted against its row index (from 0).
- Columns without numbers are ignored.
- Comma, tab, semicolon and space separated files work, with or without a header line (including the `# a,b,c` header `numpy.savetxt` writes). Columns without a header are named `col1`, `col2`, …

## On the plot

| Action | Result |
|---|---|
| Move the mouse | Cursor line, a ring on each series, values in the legend |
| Drag sideways | Zoom into that X range (all subplots together) |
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

Images are laid out as on screen, with 1, 2, 4 or 6 times its pixels (Options ▸ Layout ▸ Image resolution, 2× unless changed). Higher stays sharp when enlarged or printed and makes a bigger file.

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
- **Add columns from another file**: its columns appear as extra Y choices. They are drawn against that file's own X values (its column with the same name as X, otherwise its first column), so the two files need not have the same samples.
- **Computed columns**: a name and a formula using column names and maths, e.g. `position * 2`, `sqrt(a*a + b*b)`, `col("my column") - 1`. Tick the new column under Y.

### Layout

- Title.
- **Subplots**: one plot, stacked, side by side, or grid. Subplots that do not fit side by side continue on the next row.
- **Groups**: each group is one subplot with its own series, title, X / Y labels and X / Y range. A series can be in several groups; series in no group get a subplot of their own.
- Legend on / off, values under the cursor in the legend, cursor on / off.
- **Image resolution** for saved and copied images: 1×, 2×, 4× or 6× the size on screen.

### Lines

- Vertical (`X =`) and horizontal (`Y =`) lines at any value, with an optional label and colour.
- **values**: writes the number where the line meets each series: the Y value beside a vertical line, the X value above a horizontal one. Between two samples the value is interpolated linearly.
- **in legend** (one vertical line): the legend shows the values at that X whenever the cursor is off the plot, and in saved images.
- Lines appear on every subplot.

### Series

For each Y column: colour, label, line width (default 2), opacity, and a marker at every sample (circle, square, triangle, diamond, cross, plus).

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

Plots are drawn with [uPlot](https://github.com/leeoniya/uPlot) (MIT). Toolbar icons are [Codicons](https://github.com/microsoft/vscode-codicons) by Microsoft (CC BY 4.0). Licence texts are in `THIRD-PARTY-NOTICES.md`. The extension icon is original to this project.
