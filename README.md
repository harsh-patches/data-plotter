# Data Plotter

Open a CSV file as a plot in VS Code. Small on purpose: about 1,000 lines, no build step, no dependencies to install.

## Use

- Right-click a `.csv` / `.tsv` / `.dat` / `.txt` file → **Data Plotter: Plot File**, or press `Ctrl+Alt+P` with the file open.
- Or **Open With… → Data Plotter Plot**. To make a normal click open the plot, run **Data Plotter: Open CSV Files as Plots by Default (toggle)**.

The first column is X and every other column is Y. A file with one column is plotted against its row index (from 0). Columns without numbers are ignored. Comma, tab, semicolon and space separated files work, with or without a header line (including the `# a,b,c` header `numpy.savetxt` writes).

Drag across the plot to zoom, double-click to go back.

## Toolbar

| Button | What it does |
|---|---|
| Options | Everything below |
| View ▸ Live off / on | Redraw automatically when the file changes (off by default) |
| View ▸ Mark off / on | While on, a click on the plot pins a vertical line at that sample and shows the values there |
| View ▸ Remove all marks and lines | Clears every line. A single line is removed with the small ✕ at its foot (shown while the mouse is over the plot) |
| View ▸ Theme | Light / dark for every plot; remembered (`dataPlotter.theme`: `light`, `dark`, `auto`) |
| Refresh | Reads the file again and returns to the full range |
| Save ▸ Copy to clipboard / Save as PNG | The plot as an image, at the PNG size from Options or as on screen |
| Save ▸ Save to workspace | Remembers the options for files with this name in `.vscode/data-plotter.json` |

## Options

- **Data**: X column or Row index; Y columns; columns from another file; computed columns (`position * 2`, `sqrt(a*a + b*b)`, `col("my column") - 1`).
- **Series**: label, colour, width, opacity, marker shape.
- **Axes**: X and Y labels, fixed range, log scale, number of digits, axis colour, grid.
- **Layout**: title, subplots (stacked, side by side, grid), subplot groups each with their own title, axis labels and X / Y range, legend, values under the cursor, cursor, PNG size.
- **Lines**: vertical (`X =`) and horizontal (`Y =`) lines, optionally with the values where they meet each series, and one vertical line whose values the legend shows (also in saved images).

In the dialog, **Undo** takes back the last change, **Save** keeps the changes and closes, **Reset to defaults** goes back to the automatic plot. Use **Save to workspace** in the toolbar to remember the options for next time.

Columns from another file are drawn against that file's own X values: its column with the same name as X, otherwise its first column.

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
