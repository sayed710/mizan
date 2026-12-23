import { lazy, Suspense, useEffect, useState } from 'react';
import { getUser, useDb } from './store.js';
import { apps, findLeaf, targetOf } from './models/index.js';
import { Home } from './Home.jsx';
import { appOpen } from './access.js';
import { stockDocument } from './models/stock-print.js';
import { Navbar } from './Navbar.jsx';
import { ActionView } from './views/ActionView.jsx';
import { FormView } from './views/FormView.jsx';
import { ErrorBoundary, Loading } from './ui.jsx';

// Screens outside the list/form views load on first visit.
const view = (load, name) => lazy(() => load().then((m) => ({ default: m[name] })));
const Dashboard = view(() => import('./views/Dashboard.jsx'), 'Dashboard');
const Settings = view(() => import('./views/Settings.jsx'), 'Settings');
const Pos = view(() => import('./views/Pos.jsx'), 'Pos');
const Discuss = view(() => import('./views/Discuss.jsx'), 'Discuss');
const Reports = view(() => import('./views/Reports.jsx'), 'Reports');
const Barcode = view(() => import('./views/Pages.jsx'), 'Barcode');
const Overview = view(() => import('./views/Pages.jsx'), 'Overview');
const ShopFloor = view(() => import('./views/Pages.jsx'), 'ShopFloor');
const Website = view(() => import('./views/Website.jsx'), 'Website');
const AppStore = view(() => import('./views/AppStore.jsx'), 'AppStore');
const CapTable = view(() => import('./views/AppStore.jsx'), 'CapTable');
const Kiosk = view(() => import('./views/AppStore.jsx'), 'Kiosk');
const SurveyResults = view(() => import('./views/Survey.jsx'), 'SurveyResults');
const SurveyTake = view(() => import('./views/Survey.jsx'), 'SurveyTake');
const Spreadsheet = view(() => import('./views/Spreadsheet.jsx'), 'Spreadsheet');
const Studio = view(() => import('./views/Studio.jsx'), 'Studio');
const Kitchen = view(() => import('./views/Kitchen.jsx'), 'Kitchen');
const Knowledge = view(() => import('./views/Knowledge.jsx'), 'Knowledge');
const FollowUpLetter = view(() => import('./views/FollowUpLetter.jsx'), 'FollowUpLetter');
const FollowUpWizard = view(() => import('./views/FollowUpLetter.jsx'), 'FollowUpWizard');
const PrintDoc = view(() => import('./views/PrintDoc.jsx'), 'PrintDoc');
const StockPrint = view(() => import('./views/StockPrint.jsx'), 'StockPrint');
const Labels = view(() => import('./views/Labels.jsx'), 'Labels');
const AnalysisPage = view(() => import('./views/Analysis.jsx'), 'AnalysisPage');
const BankReconcile = view(() => import('./views/BankReconcile.jsx'), 'BankReconcile');
const LockDates = view(() => import('./views/LockDates.jsx'), 'LockDates');

// Routes: #/                          home
//         #/<app>/<menu>?view=v&rel=   action (kanban | list | graph | pivot | calendar)
//         #/<app>/<menu>/<id|new>      form
function parseHash(hash = location.hash) {
  const [path, query = ''] = String(hash ?? '').replace(/^#\/?/, '').split('?');
  const [app, menu, id] = path.split('/').filter(Boolean);
  return { app, menu, id, query, params: new URLSearchParams(query) };
}

function remapIdList(raw, map) {
  let changed = false;
  const remapped = String(raw).split(',').map((part) => {
    const trimmed = part.trim();
    const mapped = map[Number(trimmed)] ?? map[trimmed];
    if (mapped != null && String(mapped) !== trimmed) {
      changed = true;
      return String(mapped);
    }
    return trimmed;
  });
  return changed ? remapped.join(',') : null;
}

/** Return the updated hash when `mizan:remapped` changes an ID in the current route, or null. */
export function remapHash(hash, detail) {
  const { app: appId, menu, id, query, params } = parseHash(hash);
  const model = (appId === 'print' || appId === 'preview' || appId === 'labels')
    ? menu
    : apps.find((a) => a.id === appId) && findLeaf(apps.find((a) => a.id === appId), menu)?.model;
  const map = model && detail?.[model];
  if (!map) return null;
  if (appId === 'labels') {
    const rawIds = params.get('ids');
    const nextIds = rawIds ? remapIdList(rawIds, map) : null;
    if (nextIds == null) return null;
    params.set('ids', nextIds);
    const nextQuery = [...params.entries()]
      .map(([k, v]) => `${encodeURIComponent(k)}=${k === 'ids' ? v.split(',').map(encodeURIComponent).join(',') : encodeURIComponent(v)}`)
      .join('&');
    return `#/labels/${menu}?${nextQuery}`;
  }
  if (!id) return null;
  let nextId = null;
  if (appId === 'print' && id.includes(',')) {
    nextId = remapIdList(id, map);
  } else {
    const moved = map[Number(id)] ?? map[id];
    if (moved != null) nextId = String(moved);
  }
  return nextId != null ? `#/${appId}/${menu}/${nextId}${query ? `?${query}` : ''}` : null;
}

const PAGES = { analysis: AnalysisPage, dashboard: Dashboard, settings: Settings, pos: Pos, discuss: Discuss, report: Reports, barcode: Barcode, shopfloor: ShopFloor, overview: Overview, website: Website, appstore: AppStore, kiosk: Kiosk, surveytake: SurveyTake, surveyresults: SurveyResults, studio: Studio, kitchen: Kitchen, captable: CapTable, knowledge: Knowledge, spreadsheet: Spreadsheet, bankReconcile: BankReconcile, lockDates: LockDates };

export function App() {
  const db = useDb();
  const [route, setRoute] = useState(parseHash);
  useEffect(() => {
    const onHash = () => { setRoute(parseHash()); window.scrollTo(0, 0); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    const follow = (e) => {
      const next = remapHash(location.hash, e.detail);
      if (!next) return;
      if (typeof location.replace === 'function') location.replace(next);
      else location.hash = next;
    };
    window.addEventListener('mizan:remapped', follow);
    return () => window.removeEventListener('mizan:remapped', follow);
  }, []);

  if (route.app === 'print' && route.menu === 'followup') return <Suspense fallback={<Loading />}><FollowUpLetter partnerId={route.id} companyId={route.params.get('company') || undefined} at={route.params.get('at') || undefined} /></Suspense>;
  if (route.app === 'followup' && route.menu === 'send') return <Suspense fallback={<Loading />}><FollowUpWizard partnerId={route.id} companyId={route.params.get('company') || undefined} onClose={() => history.back()} /></Suspense>;
  if (['print', 'preview'].includes(route.app) && stockDocument(route.menu)) return <Suspense fallback={<Loading />}><StockPrint model={route.menu} id={route.id} report={route.params.get('report')} preview={route.app === 'preview'} out={route.params.get('out')} /></Suspense>;
  if (route.app === 'labels') return <Suspense fallback={<Loading />}><Labels key={`${route.menu}|${route.params.get('kind') ?? ''}|${route.params.get('next') ?? ''}`} model={route.menu} params={route.params} /></Suspense>;
  if (route.app === 'print') return <Suspense fallback={<Loading />}><PrintDoc model={route.menu} id={route.id} proforma={route.params.get('report') === 'proforma'} report={route.params.get('report') || null} /></Suspense>;
  if (route.app === 'preview') return <Suspense fallback={<Loading />}><PrintDoc model={route.menu} id={route.id} preview={true} proforma={route.params.get('report') === 'proforma'} report={route.params.get('report') || null} /></Suspense>;
  if (route.app === 'open') {
    // #/open/<model>/<id>: jump to the record inside whichever app shows that model.
    location.replace(`${targetOf(route.menu, db.settings?.uninstalled)}/${route.id}`);
    return null;
  }
  const app = apps.find((a) => a.id === route.app);
  // Uninstalled apps and apps outside the user's allow-list are not reachable by URL either.
  if (!app || !appOpen(db, getUser(), app.id)) return <Home />;
  if (app.id === 'accounting' && route.menu === 'partner-ledger-payable') {
    const params = new URLSearchParams(route.query);
    params.set('accountType', 'payable');
    location.replace(`#/accounting/partner-ledger?${params}`);
    return null;
  }
  const leaf = findLeaf(app, route.menu, db);
  const base = `#/${app.id}/${leaf.key}`;
  const Page = PAGES[leaf.type];

  let content;
  if (Page) content = <Page key={`${leaf.key}:${route.id ?? ""}`} leaf={leaf} id={route.id} params={route.params} />;
  else if (route.id) content = <FormView key={`${leaf.model}:${route.id}`} leaf={leaf} id={route.id} base={base} params={route.params} />;
  // JSON keeps an explicitly cleared selection (`?filter=`) apart from a fresh visit, so the menu reopens on the defaults.
  else content = <ActionView key={`${base}?${route.params.get('rel') ?? ''}&${JSON.stringify(route.params.getAll('filter'))}`} leaf={leaf} base={base} params={route.params} />;

  return (
    <div className="shell">
      <Navbar app={app} active={leaf.key} />
      <ErrorBoundary key={location.hash.split('?')[0]}><Suspense fallback={<Loading />}>{content}</Suspense></ErrorBoundary>
    </div>
  );
}
