// Client side of the report PDF export: ask the server for the PDF and hand it to the browser as a download.
import { isServer } from './store.js';
import { t } from './i18n.js';

/**
 * Download the PDF of one report for the filters sent.
 * @param {object} payload the report kind and its filters, as the PDF route expects them
 * @param {string} filename the name the browser saves the file under
 */
export async function downloadReportPdf(payload, filename = 'report.pdf') {
  if (!isServer()) throw new Error(t('The PDF export needs the server'));
  const res = await fetch('/api/report/pdf', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'mizan' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    let message = t('Could not generate the PDF');
    try {
      const data = await res.json();
      if (data?.error) message = t(data.error);
    } catch { /* the server answered with something else than JSON */ }
    throw new Error(message);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
