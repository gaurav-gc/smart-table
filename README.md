# Smart Table: a Tableau dashboard extension

Smart Table shows any worksheet on a dashboard as an easier table to work with:

- **Full column names.** Headers wrap instead of getting cut off ("Active U..").
- **Drag and drop columns.** Drag a header left or right to move it. Drag its right edge to resize it. Double-click the edge to auto-fit.
- **Choose your columns.** The **Columns** panel lets you tick columns on or off, drag them into order, rename them, and search by name.
- **Sorting.** Click a header to sort it. Shift+click another header to add a second sort.
- **Easy filters.** Every header has a ▾ menu with **Filter…**:
  - Text columns get a searchable checklist with row counts.
  - Number and date columns get from/to fields.
  - Active filters show as chips in the toolbar, and you can click a chip to edit or remove it.
  - A search box at the top searches across every column.
- **Freeze columns.** Use **Freeze columns up to here** to keep the first columns in view while you scroll. Repeated values in frozen columns are hidden, so a company name shows once per group, like your Client Users table.
- **Totals row.** You can turn on Sum, Avg, Min or Max for each number column, or Count for a text column. Totals follow the active filters.
- **Copy / Export CSV.** Both include only the rows and columns you're looking at. **Copy** pastes straight into Excel.
- **Measure Names / Measure Values.** If a crosstab is built with Measure Names on Columns, each measure becomes its own column.
- **Saved layouts.**
  - Authors: when you arrange the table while editing the dashboard, that becomes the default saved in the workbook.
  - Viewers: each viewer's own changes are kept in their browser. **Reset** goes back to the author's default.
- **Optional row click → selection.** Clicking a row selects that mark on the source sheet, so dashboard actions can fire from the table.

Dashboard filters, parameters and the Trailing Months control keep working as they do now. When they change the source sheet, the table refreshes itself.

---

## Files

| File | What it is |
|---|---|
| `index.html`, `app.js`, `styles.css` | The extension itself |
| `lib/tableau.extensions.1.latest.min.js` | Tableau's Extensions API library (official, from github.com/tableau/extensions-api) |
| `demo/mock-tableau.js` | Sample data so you can try it in a browser. It's only used when the URL ends in `?demo`. |
| `SmartTable-local.trex` | Manifest for testing in Tableau Desktop from your own machine |
| `SmartTable-hosted.trex` | Manifest for Tableau Server/Cloud. Edit the URL inside before using it. |
| `icon.png` | Extension icon (it's also embedded in the .trex files) |

---

## 1. Try it in a browser (2 minutes, no Tableau)

```bash
cd smart-table
python -m http.server 8765
```

Then open <http://localhost:8765/index.html?demo>. Add `&viewer` to the URL to see what a viewer gets: there's no settings gear, and changes are saved only for that person.

## 2. Use it in Tableau Desktop

1. Keep the local server from step 1 running.
2. **Put the source sheet on the dashboard.** An extension can only read sheets that are on the same dashboard. A common setup:
   - Build a plain sheet with the fields you want, such as Client Company, the user fields and the measures. Measure Names on Columns works fine.
   - Add it to the dashboard as a floating object, make it very small, or put it in a container you hide with a Show/Hide button.
3. Drag **Extension** from the Objects pane onto the dashboard, then choose **Access Local Extensions** → `SmartTable-local.trex`. Click **OK** when asked to allow it.
4. Open the settings with the gear in the toolbar, or with **Configure** on the extension's drop-down menu. From there:
   - Pick the source sheet.
   - Choose whether to split Measure Names into columns.
   - Choose how many columns to freeze.
   - Choose whether viewers can customize the table, and whether clicking a row selects it on the sheet.
5. Arrange the columns the way you want everyone to see them. While you're authoring, that layout saves into the workbook.

## 3. Publish to Tableau Server / Tableau Cloud

The extension's files have to be reachable over **HTTPS** by anyone viewing the dashboard. It's a static site with no backend, so any of these works:

- An internal web server, or IIS / nginx
- An Azure Static Web App, an AWS S3 + CloudFront setup, or GitHub Pages (private is fine if your viewers can reach it)

Steps:

1. Upload the whole `smart-table` folder to your host. You can leave out `demo/`.
2. Open `SmartTable-hosted.trex` and replace `https://YOUR-HOST/smart-table/index.html` with the real URL. Also update the `author` line if you like.
3. A Tableau **site admin** needs to allow the URL:
   - Tableau Cloud: **Settings → Extensions → Enable specific extensions** → add the URL, and set **Allow full data access** to *No*. Smart Table only reads the sheet's summary data, so it doesn't need full data access.
   - Tableau Server: the same setting is under the site's **Settings → Extensions** (the server-wide toggle has to be on too).
4. In the workbook, swap the local extension for the hosted one: remove it, add an Extension object again, and choose `SmartTable-hosted.trex`. Then publish.

The data never leaves the viewer's browser. The host only serves the extension's code.

---

## Good to know

- **Volume.** The table reads the source sheet's summary data at the sheet's level of detail. Tens of thousands of rows are fine. For hundreds of thousands, filter the sheet down first.
- **Formats come from Tableau.** Numbers, percentages and dates show exactly as they're formatted on the source sheet. To change a format, change it on that sheet.
- **Table filters vs dashboard filters.** Filters set inside the table only affect the table. Tableau filters and parameters still drive what data the table receives.
- **Export download.** Some Tableau Server browser setups block downloads from extensions. If **Export CSV** does nothing, use **Copy** and paste into Excel.
- **Renaming a field on the sheet.** Any custom names, widths and positions for the old field are dropped, and the field shows up again with its new name.
