/* Demo stand-in for the Tableau Extensions API so the table can be tried in a normal browser
 * (open index.html?demo). Sample data is invented and loosely shaped like a utilization report.
 * Not used when the extension runs inside Tableau. */
(function () {
  'use strict';
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const int = (a, b) => Math.floor(a + rnd() * (b - a + 1));

  const companies = ['Apex Aesthetics', 'Bluepeak Clinics', 'Cedar Skin Health', 'Coastal Derm Group', 'Elm Street Medical',
    'Fairview Partners', 'Glow Labs', 'Harbor Dermatology', 'Ironwood Health', 'Juniper Medspa', 'Keystone Skin',
    'Lumen Bio', 'Maple Clinics', 'Northstar Aesthetics', 'Oakridge Derm', 'Pinecrest Skin Care'];
  const first = ['alex', 'brett', 'casey', 'dana', 'eli', 'fran', 'gray', 'harper', 'ivy', 'jordan', 'kai', 'lee', 'morgan', 'noel', 'quinn', 'riley', 'sam', 'tay'];
  const last = ['adams', 'brooks', 'chen', 'diaz', 'evans', 'fox', 'garcia', 'hill', 'ito', 'jones', 'kim', 'lopez', 'moore', 'nash', 'ortiz', 'patel'];

  const fmtNum = (v, d) => v == null ? 'Null' : v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmtPct = (v) => v == null ? 'Null' : Math.round(v * 100) + '%';
  const fmtDate = (d) => d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  const dv = (value, formattedValue) => ({ value: value == null ? '%null%' : value, nativeValue: value == null ? null : value, formattedValue: formattedValue == null ? 'Null' : formattedValue });

  // Sheet 1: long format with Measure Names / Measure Values (like a crosstab with Measure Names on Columns)
  const measures = [
    ['Active Users (Last 30 Days)', 'n1'], ['Active Users (Last 90 Days)', 'n1'], ['Active Licensed Users', 'n1'],
    ['Avg Active Days per User', 'n1'], ['Client Views (Trailing Period)', 'n0'], ['Client Views (Prior Period)', 'n1'],
    ['Dormant Users', 'n1'], ['Dormant Users %', 'p'], ['Health Score', 'n0'], ['Health Score | Engagement', 'n0'],
    ['Health Score | Adoption', 'n0'], ['Health Score | Breadth', 'n0'], ['Licenses Purchased', 'n1'],
    ['New Users (Trailing Period)', 'n1'], ['Provisioned Users', 'n1'], ['Risk Flag Count', 'n1'],
    ['Risk | Low Utilization', 'n1'], ['Risk | Declining Views', 'n1'], ['Risk | No Recent Login', 'n1'],
    ['Utilization % (Licensed)', 'p'], ['Utilization % (Provisioned)', 'p'], ['Views Change % vs Prior Period', 'p']
  ];
  const s1 = [];
  for (const c of companies) {
    const lic = int(0, 12);
    for (const [m, t] of measures) {
      let v;
      if (t === 'p') v = m.startsWith('Views Change') ? (rnd() * 3 - 0.8) : rnd();
      else if (m.startsWith('Health')) v = int(0, 100);
      else if (m.startsWith('Client Views')) v = int(0, 400);
      else if (m.startsWith('Risk |')) v = rnd() < 0.3 ? 1 : 0;
      else if (m === 'Licenses Purchased') v = lic;
      else v = int(0, Math.max(1, lic));
      if (lic === 0 && t === 'p') v = null;
      s1.push([dv(c, c), dv(m, m), dv(v, t === 'p' ? fmtPct(v) : fmtNum(v, t === 'n1' ? 1 : 0))]);
    }
  }
  const sheet1 = {
    columns: [{ fieldName: 'Client Company', dataType: 'string' }, { fieldName: 'Measure Names', dataType: 'string' }, { fieldName: 'Measure Values', dataType: 'float' }],
    data: s1
  };

  // Sheet 2: already wide
  const statuses = ['1 - Active (≤30d)', '2 - Lapsing (31-90d)', '3 - Dormant (>90d)'];
  const s2 = [];
  for (const c of companies) {
    const n = int(2, 9);
    for (let i = 0; i < n; i++) {
      const email = `${pick(first)}.${pick(last)}@${c.toLowerCase().split(' ')[0]}.example`;
      const firstSeen = new Date(Date.UTC(2024, int(0, 23), int(1, 28)));
      const lastSeen = new Date(Math.min(Date.UTC(2026, 10, 23), firstSeen.getTime() + int(10, 700) * 864e5));
      const days = Math.round((Date.UTC(2026, 10, 23) - lastSeen.getTime()) / 864e5);
      const status = days <= 30 ? statuses[0] : days <= 90 ? statuses[1] : statuses[2];
      const views = days <= 90 ? int(1, 60) : 0;
      s2.push([
        dv(c, c), dv(email, email),
        dv(...(rnd() < 0.85 ? ['Licensed', 'Licensed'] : ['Provisioned (unlicensed)', 'Provisioned (unlicensed)'])),
        dv(...(rnd() < 0.5 ? [null, null] : ['Viewer', 'Viewer'])),
        dv(status, status),
        dv(firstSeen, fmtDate(firstSeen)), dv(lastSeen, fmtDate(lastSeen)),
        dv(days <= 90 ? int(1, 20) : 0, null), dv(int(0, 15), null),
        dv(views, null), dv(rnd() * 30, null), dv(int(0, 12), null), dv(days, null)
      ].map((x, j) => (x.formattedValue === 'Null' && j >= 7 ? dv(x.nativeValue, fmtNum(x.nativeValue, j === 10 ? 1 : 0)) : x)));
    }
  }
  const sheet2 = {
    columns: ['Client Company', 'User Key (Email)', 'User | License Status', 'User | Current Role', 'User | Activity Status',
      'DAY(User | First Pageview)', 'DAY(User | Last Active)', 'AGG(Active Days (Trailing))', 'AGG(Active Days (Prior))',
      'SUM(Client Views (Trailing))', 'SUM(Client Views (Prior))', 'AGG(Client Weeks Active)', 'AGG(Days Since Last Active)']
      .map((f, i) => ({ fieldName: f, dataType: i <= 4 ? 'string' : i <= 6 ? 'date' : i === 9 || i === 10 ? 'float' : 'int' })),
    data: s2
  };

  function makeSheet(name, table) {
    return {
      name,
      getSummaryDataAsync: () => new Promise((res) => setTimeout(() => res({
        columns: table.columns.map((c, i) => Object.assign({ index: i }, c)),
        data: table.data, totalRowCount: table.data.length
      }), 150)),
      addEventListener: () => () => {},
      selectMarksByValueAsync: (crit) => { console.log('[demo] select marks', crit); return Promise.resolve(); },
      clearSelectedMarksAsync: () => Promise.resolve()
    };
  }

  const store = (() => { try { return JSON.parse(localStorage.getItem('smartTableDemoSettings') || '{}'); } catch (e) { return {}; } })();
  const mode = /[?&]viewer\b/.test(location.search) ? 'viewing' : 'authoring';

  window.tableau = {
    TableauEventType: { FilterChanged: 'filter-changed', SummaryDataChanged: 'summary-data-changed', ParameterChanged: 'parameter-changed' },
    SelectionUpdateType: { Replace: 'select-replace' },
    extensions: {
      initializeAsync: () => Promise.resolve(),
      environment: { mode },
      settings: {
        get: (k) => store[k],
        set: (k, v) => { store[k] = v; },
        saveAsync: () => { try { localStorage.setItem('smartTableDemoSettings', JSON.stringify(store)); } catch (e) { /* ignore */ } return Promise.resolve(store); }
      },
      dashboardContent: {
        dashboard: {
          name: 'Utilization Report (demo)',
          worksheets: [makeSheet('Client Utilization by Company', sheet1), makeSheet('Client Users: Activity and Usage', sheet2)],
          getParametersAsync: () => Promise.resolve([])
        }
      }
    }
  };
})();
