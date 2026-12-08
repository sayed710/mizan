import { useState } from 'react';
import { create, read, unlink } from '../orm.js';
import { commit, getDb, getUser } from '../store.js';
import { currentCompany } from '../models/company.js';
import { savedReportFiltersFor } from '../models/configurableReports.js';
import { t } from '../i18n.js';

/**
 * Dropdown and inline save/delete controls for journal-item report saved filters
 * (`account.report.filter`, Odoo `filter_aml_ir_filters`).
 */
export function SavedReportFilters({
  db,
  reportId = null,
  reportKey = null,
  companyId = 'all',
  currentOptions = {},
  onApply,
  selectedFilterId = '',
  onSelectedChange,
  userLogin = null,
  disabled = false,
}) {
  const [saveOpen, setSaveOpen] = useState(false);
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const user = getUser();
  const login = userLogin ?? user?.login ?? 'local';
  const resolvedCompanyId = companyId && companyId !== 'all' ? Number(companyId) : currentCompany(db);
  const filters = savedReportFiltersFor(db, {
    reportId,
    reportKey,
    userLogin: login,
    companyId: companyId === 'all' ? 'all' : resolvedCompanyId,
  });

  const selected = filters.find((f) => String(f.id) === String(selectedFilterId)) ?? null;
  const isAdmin = Boolean(user?.isAdmin);
  const canDelete = Boolean(
    selected && (!user || (selected.is_shared ? (isAdmin || (selected.owner_login ?? null) === login) : selected.user_login === login)),
  );

  const handleSelect = (e) => {
    const val = e.target.value;
    setError('');
    onSelectedChange?.(val);
    if (!val) return;
    const match = filters.find((f) => String(f.id) === String(val));
    if (!match) return;
    try {
      const parsed = typeof match.options_json === 'string'
        ? JSON.parse(match.options_json || '{}')
        : (match.options_json ?? {});
      onApply?.(parsed, match);
    } catch {
      setError(t('Saved filter options must be valid JSON'));
    }
  };

  const handleSave = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t('Enter a filter name'));
      return;
    }
    const source = getDb();
    const saveCompanyId = reportId != null
      ? (read(source, 'account.report', reportId)?.company_id ?? resolvedCompanyId)
      : resolvedCompanyId;
    if (!saveCompanyId) {
      setError(t('Select a company before saving a filter'));
      return;
    }
    setSaving(true);
    setError('');
    try {
      const targetLogin = shared ? null : login;
      const { db: next, id: createdId } = create(source, 'account.report.filter', {
        name: trimmed,
        report_id: reportId ?? null,
        report_key: reportKey ?? null,
        user_login: targetLogin,
        owner_login: shared ? login : null,
        is_shared: shared,
        options_json: { ...(currentOptions ?? {}) },
        company_id: saveCompanyId,
        active: true,
      });
      const res = await commit(next);
      if (res && res.ok === false) {
        setError(res.error ? t(res.error) : t('Could not save filter'));
        return;
      }
      setName('');
      setShared(false);
      setSaveOpen(false);
      if (createdId != null) onSelectedChange?.(String(createdId));
    } catch (err) {
      setError(err instanceof Error ? t(err.message) : t('Could not save filter'));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!selected || !canDelete) return;
    setSaving(true);
    setError('');
    try {
      const next = unlink(getDb(), 'account.report.filter', [selected.id]);
      const res = await commit(next);
      if (res && res.ok === false) {
        setError(res.error ? t(res.error) : t('Could not delete filter'));
        return;
      }
      onSelectedChange?.('');
    } catch (err) {
      setError(err instanceof Error ? t(err.message) : t('Could not delete filter'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <span className="saved-report-filters" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
      <label>
        {t('Saved Filters')}{' '}
        <select
          aria-label={t('Saved Filters')}
          value={selectedFilterId}
          disabled={disabled || saving}
          onChange={handleSelect}
        >
          <option value="">{t('None')}</option>
          {filters.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}{f.is_shared ? ` (${t('Shared')})` : ''}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="btn sm no-export"
        disabled={disabled || saving}
        onClick={() => { setSaveOpen((v) => !v); setError(''); }}
      >
        {t('Save Filter')}
      </button>
      {canDelete && (
        <button
          type="button"
          className="btn sm no-export"
          disabled={disabled || saving}
          onClick={handleDelete}
        >
          {t('Delete Filter')}
        </button>
      )}
      {saveOpen && (
        <span className="no-export" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
          <input
            type="text"
            aria-label={t('Filter Name')}
            placeholder={t('Filter Name')}
            value={name}
            disabled={saving}
            onChange={(e) => setName(e.target.value)}
          />
          <label>
            <input
              type="checkbox"
              checked={shared}
              disabled={saving}
              onChange={(e) => setShared(e.target.checked)}
            />{' '}
            {t('Share with all users')}
          </label>
          <button
            type="button"
            className="btn primary sm"
            disabled={saving || !name.trim()}
            onClick={handleSave}
          >
            {t('Save')}
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={saving}
            onClick={() => { setSaveOpen(false); setError(''); }}
          >
            {t('Cancel')}
          </button>
        </span>
      )}
      {error && <span className="alert no-export" role="alert">{error}</span>}
    </span>
  );
}
