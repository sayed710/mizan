// Sales teams with lead assignment rules, and predictive lead scoring learned from won and lost leads.
import { search, write, writeMany } from '../orm.js';
import { addDays, today } from './common.js';
import { isWonLead } from './crm.js';

/** Minimum closed leads before scores are trusted; below it the stage probability is kept. */
export const MIN_CLOSED_LEADS = 5;
/** A tag seen on fewer closed leads than this says nothing yet (Odoo's rule). */
export const MIN_TAG_LEADS = 50;
const FEATURES = ['country', 'medium', 'source'];

// Only an archived lead at probability 0 is lost; one that was merely archived teaches nothing.
const isLostLead = (db, l) => l.active === false && Number(l.probability) === 0 && !isWonLead(db, l);

const featuresOf = (l) => [
  ...FEATURES.filter((f) => l[f]).map((f) => [f, String(l[f]).toLowerCase()]),
  ...[...new Set((l.tag_ids ?? []).map((t) => String(t).toLowerCase()))].map((t) => ['tag', t]),
];

/**
 * Scorer for open leads: Odoo's frequency method (naive Bayes over stage, country, medium, source and tags) learned
 * once from closed leads, with add-one smoothing so a short history cannot give certainties. A won lead counts as
 * having been through every stage, a lost one through its stage and the earlier ones. Null without enough history.
 */
function scorer(db) {
  const all = db.records['crm.lead'] ?? [];
  const won = all.filter((l) => isWonLead(db, l));
  const lost = all.filter((l) => isLostLead(db, l));
  if (won.length + lost.length < MIN_CLOSED_LEADS || !won.length || !lost.length) return null;

  // feature -> value -> [won, lost]
  const counts = new Map();
  [won, lost].forEach((list, side) => list.forEach((l) => featuresOf(l).forEach(([f, v]) => {
    const values = counts.get(f) ?? counts.set(f, new Map()).get(f);
    (values.get(v) ?? values.set(v, [0, 0]).get(v))[side] += 1;
  })));
  for (const [v, [w, l]] of counts.get('tag') ?? []) if (w + l < MIN_TAG_LEADS) counts.get('tag').delete(v);
  const totals = new Map([...counts].map(([f, values]) => [f, [...values.values()].reduce(([w, l], c) => [w + c[0] + 1, l + c[1] + 1], [0, 0])]));

  const stages = db.records['crm.stage'] ?? [];
  const sequenceOf = (v) => {
    const stage = stages.find((s) => s.id === v || String(s.name).toLowerCase() === String(v).toLowerCase());
    return stage ? Number(stage.sequence) || 0 : null;
  };
  const lostAt = lost.map((l) => sequenceOf(l.stage_id)).filter((s) => s !== null);

  return (lead) => {
    // Work in log-odds so many features do not underflow.
    let logOdds = Math.log(won.length / lost.length);
    const at = sequenceOf(lead.stage_id);
    // Every won lead went through this stage, so only the share of lost leads that got this far moves the odds.
    if (at !== null) logOdds -= Math.log((lostAt.filter((s) => s >= at).length + 1) / (lostAt.length + 1));
    for (const [f, v] of featuresOf(lead)) {
      const seen = counts.get(f)?.get(v);
      if (!seen) continue; // a value no closed lead had says nothing either way
      const [w, l] = totals.get(f);
      logOdds += Math.log((seen[0] + 1) / w) - Math.log((seen[1] + 1) / l);
    }
    const percent = Math.round((100 / (1 + Math.exp(-logOdds))) * 100) / 100;
    return Math.min(99.99, Math.max(0.01, percent)); // an open lead is never certain
  };
}

/** Probability (%) that an open lead is won, or null when there is not enough history. */
export function predictiveProbability(db, lead) {
  const score = scorer(db);
  if (!score) return null;
  return isWonLead(db, lead) ? 100 : score(lead);
}

/** Refresh the automated probability of every open lead (kept in step by the scheduler), in one batch. */
export function refreshProbabilities(db) {
  const score = scorer(db);
  if (!score) return db;
  const updates = new Map();
  for (const l of search(db, 'crm.lead').filter((x) => !isWonLead(db, x))) {
    const p = score(l);
    if (p !== l.automated_probability) updates.set(l.id, { automated_probability: p });
  }
  return writeMany(db, 'crm.lead', updates);
}

const matchesTeam = (team, lead) => (!team.country || String(lead.country ?? '').toLowerCase() === team.country.toLowerCase())
  && (!team.tag || (lead.tag_ids ?? []).includes(team.tag));

/** Days a member's capacity covers; each day takes its share of it. */
const CAPACITY_DAYS = 30;
// A capacity of 0 takes the member out of rotation (Odoo); a member stored with no capacity at all has no limit.
const unlimited = (m) => m.capacity == null || m.capacity === '';
const dailyQuota = (capacity) => Math.max(1, Math.round(capacity / CAPACITY_DAYS)); // small capacities still get leads

/**
 * Assign unassigned open leads matching the team's rules to its members, most likely first, to the least loaded member.
 * A member takes at most a day's share of their capacity per day and never more than the capacity in 30 days.
 * `force` (the Assign Leads button, as in Odoo) hands out a day's share even if today's was already given.
 */
export function assignLeads(db, team, at = today(), { force = false } = {}) {
  const since = addDays(at, -CAPACITY_DAYS);
  const members = (team.member_ids ?? []).filter((m) => m.name && (unlimited(m) || Number(m.capacity) > 0));
  if (!members.length) return db;
  // The score is worked out now, so new leads rank by it too; without enough history the probability decides.
  const score = scorer(db);
  const rank = (l) => (score ? score(l) : Number(l.probability) || 0);
  const leads = search(db, 'crm.lead')
    .filter((l) => !l.assign_date && !l.user && !isWonLead(db, l) && (!l.team_id || l.team_id === team.id) && (!team.company_id || (l.company_id ?? 1) === team.company_id) && matchesTeam(team, l))
    .map((lead) => ({ lead, chance: rank(lead) }))
    .sort((a, b) => b.chance - a.chance)
    .map(({ lead }) => lead);
  // Every lead given in the window counts, also those lost or archived since.
  const load = new Map(members.map((m) => {
    const got = (db.records['crm.lead'] ?? []).filter((l) => l.team_id === team.id && l.user === m.name && (l.assign_date ?? '') > since);
    return [m.name, { month: got.length, day: force ? 0 : got.filter((l) => l.assign_date >= at).length }];
  }));
  const hasRoom = (m) => unlimited(m) || (load.get(m.name).month < Number(m.capacity) && load.get(m.name).day < dailyQuota(Number(m.capacity)));
  return leads.reduce((acc, lead) => {
    const [next] = members.filter(hasRoom).sort((a, b) => load.get(a.name).month - load.get(b.name).month || a.name.localeCompare(b.name));
    if (!next) return acc;
    const { month, day } = load.get(next.name);
    load.set(next.name, { month: month + 1, day: day + 1 });
    return write(acc, 'crm.lead', lead.id, { team_id: team.id, user: next.name, assign_date: at });
  }, db);
}

/** Every team with auto-assignment on, in sequence (the scheduler runs this). */
export const assignAllTeams = (db, at = today()) => search(db, 'crm.team').filter((t) => t.auto_assign && t.active !== false)
  .sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0)).reduce((acc, t) => assignLeads(acc, t, at), db);

// Salespeople are names, so the employees of that name say which companies they work for. A name no employee carries
// cannot be checked and is accepted.
const worksElsewhere = (db, name, companyId) => {
  const employees = (db.records['hr.employee'] ?? []).filter((e) => e.name === name && e.active !== false);
  return employees.length > 0 && !employees.some((e) => (e.company_id ?? 1) === companyId);
};

/** A team of one company has its leader and members in it. Checked when any of the three changes. */
function teamCompanyError(db, before, r) {
  const same = (key) => before && JSON.stringify(before[key] ?? null) === JSON.stringify(r[key] ?? null);
  if (!r.company_id || ['company_id', 'leader', 'member_ids'].every(same)) return null;
  const outsider = [r.leader, ...(r.member_ids ?? []).map((m) => m.name)].find((name) => name && worksElsewhere(db, name, r.company_id));
  if (outsider) return `${outsider} does not belong to the company of this sales team`;
  if (same('company_id') || !(db.records['crm.lead'] ?? []).some((l) => l.team_id === r.id && (l.company_id ?? 1) !== r.company_id)) return null;
  return 'This sales team has leads of another company: move them to another team first';
}

/** A lead follows a team of its own company or a shared one. Checked when either changes. */
export function leadTeamError(db, before, lead) {
  if (!lead.team_id || (before && before.team_id === lead.team_id && before.company_id === lead.company_id)) return null;
  const company = (db.records['crm.team'] ?? []).find((t) => t.id === lead.team_id)?.company_id;
  return company && company !== (lead.company_id ?? 1) ? 'This sales team belongs to another company' : null;
}

export const crmTeamModels = {
  'crm.team': {
    label: 'Sales Teams',
    fields: {
      name: { type: 'char', label: 'Sales Team', required: true },
      sequence: { type: 'integer', label: 'Sequence' },
      // Empty (as on teams saved before this field): shared, takes the leads of every company.
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true, placeholder: 'Visible to all' },
      leader: { type: 'char', label: 'Team Leader' },
      alias_email: { type: 'char', label: 'Email Alias' },
      auto_assign: { type: 'boolean', label: 'Auto Assignment' },
      country: { type: 'char', label: 'Country Rule' },
      tag: { type: 'char', label: 'Tag Rule' },
      member_ids: {
        type: 'one2many', label: 'Members',
        fields: { name: { type: 'char', label: 'Salesperson' }, capacity: { type: 'integer', label: 'Leads per 30 days (empty = no limit, 0 = out of rotation)' } },
        newLine: () => ({ name: '', capacity: 30 }),
      },
      active: { type: 'boolean', label: 'Active' },
    },
    defaults: () => ({ sequence: 10, auto_assign: true, member_ids: [], active: true }),
    guard: teamCompanyError,
    kanban: { title: 'name', lines: ['leader', 'country', 'tag'], counter: { label: 'Opportunities', model: 'crm.lead', field: 'team_id' } },
    list: ['sequence', 'name', 'leader', 'auto_assign'],
    form: {
      title: 'name',
      buttons: [{ label: 'Assign Leads', primary: true, run: (db, r) => ({ db: assignLeads(db, r, today(), { force: true }) }) }],
      groups: [['leader', 'alias_email', 'sequence', 'company_id'], ['auto_assign', 'country', 'tag', 'active']],
      tabs: [{ label: 'Members', fields: ['member_ids'] }],
      smart: [{ label: 'Pipeline', model: 'crm.lead', field: 'team_id', target: 'crm/pipeline' }],
    },
  },
};
