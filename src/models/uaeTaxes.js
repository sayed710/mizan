// UAE (FTA) VAT: tax set and VAT201 tax grids, shared by the 'ae' chart template and the 'ae_vat' return template.

/** Emirate sale taxes and the VAT201 box 1 line each one feeds. */
export const UAE_EMIRATES = [
  ['AZ', 'Abu Dhabi', '1a'],
  ['DU', 'Dubai', '1b'],
  ['SH', 'Sharjah', '1c'],
  ['AJ', 'Ajman', '1d'],
  ['UQ', 'Umm Al Quwain', '1e'],
  ['RK', 'Ras Al-Khaimah', '1f'],
  ['FU', 'Fujairah', '1g'],
];

/** Tax grid (account tag) name for a VAT201 box and column. */
export const uaeGrid = (box, kind) => `VAT201 ${box} ${{ base: 'Base', tax: 'Tax', adjustment: 'Adjustment' }[kind]}`;

/** Emirate sale tax name for a res.country.state code, or null outside the UAE emirates. */
export const uaeEmirateTaxName = (stateCode) => (UAE_EMIRATES.some(([code]) => code === stateCode) ? `5% ${stateCode}` : null);

/**
 * UAE tax set. `tax` rows are [factor %, account role, grid box]; account roles are resolved by the chart
 * installer ('output' = VAT output, 'input' = VAT input, 'rc_input' = recoverable reverse-charge VAT, 'customs' = Customs
 * expense). `amount_type` defaults to percent; `priceIncluded` marks a price-included tax.
 * Reverse charge books +100% recoverable input and -100% output, so the bill total excludes the tax.
 */
export const UAE_TAX_SPECS = [
  ...UAE_EMIRATES.map(([code, , box]) => ({ name: `5% ${code}`, type_tax_use: 'sale', amount: 5, label: '5%', taxCode: 'SR', base: [box], tax: [[100, 'output', box]] })),
  { name: '0%', type_tax_use: 'sale', amount: 0, label: '0%', taxCode: 'ZR', base: ['4'], tax: [[100, null, null]] },
  { name: '0% EX', type_tax_use: 'sale', amount: 0, label: '0% Export', taxCode: 'ZR', base: ['4'], tax: [[100, null, null]] },
  { name: '0% EXT', type_tax_use: 'sale', amount: 0, label: 'Exempt', taxCode: 'EX', base: ['5'], tax: [[100, null, null]] },
  { name: '5% TR TS', type_tax_use: 'sale', amount: 5, label: '5% Tax Refund', taxCode: 'SR', base: ['2'], tax: [[100, 'output', '2']] },
  { name: 'Out of Scope', type_tax_use: 'sale', amount: 0, label: 'Out of Scope', taxCode: 'OS', base: [], tax: [[100, null, null]] },
  { name: '5%', type_tax_use: 'purchase', amount: 5, label: '5%', taxCode: 'SR', base: ['9'], tax: [[100, 'input', '9']] },
  { name: '0%', type_tax_use: 'purchase', amount: 0, label: '0%', taxCode: 'ZR', base: [], tax: [[100, null, null]] },
  { name: '0% EXT', type_tax_use: 'purchase', amount: 0, label: 'Exempt', taxCode: 'EX', base: [], tax: [[100, null, null]] },
  { name: '5% R C', type_tax_use: 'purchase', amount: 5, label: '5% Reverse Charge', taxCode: 'RC', base: ['3', '10'], tax: [[100, 'rc_input', '10'], [-100, 'output', '3']] },
  // Non-VAT-registered importers: the customs VAT paid is the whole line price, booked to Customs and kept out of VAT closing.
  { name: '5% EX ONLY', type_tax_use: 'purchase', amount: 100, amount_type: 'division', priceIncluded: true, label: '5% Import', taxCode: 'IM', base: [], tax: [[100, 'customs', null]] },
  { name: '5% EX P', type_tax_use: 'purchase', amount: 5, label: '5% Import Postponed', taxCode: 'IM', base: ['6', '10'], tax: [[100, 'rc_input', '10'], [-100, 'output', '6']] },
];

const grids = (box, base = 1, tax = 1) => ({ base: [[uaeGrid(box, 'base'), base]], tax: [[uaeGrid(box, 'tax'), tax]] });
/**
 * Detail box with the FTA Adjustment column, read from manual items tagged with the box's adjustment grid. Their
 * contribution is the raw debit-positive balance, so output boxes negate it (a debit to output VAT lowers tax due).
 */
const withAdjustment = (box, sign) => ({ ...grids(box), adjustment: [[uaeGrid(box, 'adjustment'), sign]] });

/**
 * VAT201 boxes. Detail boxes read tax grids (sign 1 for the side's natural direction; reverse-charge output rows
 * sit on purchase documents, so their output grid is negated). Totals sum other boxes; tax-only totals (12-14) add
 * the summed boxes' adjustments to their tax, as on the FTA form. `role` marks the statutory output/input/payable.
 */
export const UAE_VAT201_BOXES = [
  ...UAE_EMIRATES.map(([, name, box]) => ({ code: box, label: `1${box.slice(1)}. Standard rated supplies in ${name}`, ...withAdjustment(box, -1) })),
  { code: '2', label: '2. Tax refunds provided to tourists', ...grids('2') },
  { code: '3', label: '3. Supplies subject to reverse charge provisions', ...grids('3', 1, -1) },
  { code: '4', label: '4. Zero-rated supplies', base: [[uaeGrid('4', 'base'), 1]], tax: [] },
  { code: '5', label: '5. Exempt supplies', base: [[uaeGrid('5', 'base'), 1]], tax: [] },
  { code: '6', label: '6. Goods imported into the UAE', ...grids('6', 1, -1) },
  { code: '7', label: '7. Adjustments to goods imported into the UAE', ...grids('7', 1, -1) },
  { code: '8', label: '8. Totals', sum: ['1a', '1b', '1c', '1d', '1e', '1f', '1g', '2', '3', '4', '5', '6', '7'], adjustable: true },
  { code: '9', label: '9. Standard rated expenses', ...withAdjustment('9', 1) },
  { code: '10', label: '10. Supplies subject to the reverse charge provisions', ...grids('10') },
  { code: '11', label: '11. Totals', sum: ['9', '10'], adjustable: true },
  { code: '12', label: '12. Total value of due tax for the period', sum: ['8'], taxOnly: true, role: 'output' },
  { code: '13', label: '13. Total value of recoverable tax for the period', sum: ['11'], taxOnly: true, role: 'input' },
  { code: '14', label: '14. Payable tax for the period', sum: ['12'], minus: ['13'], taxOnly: true, netPayable: true, role: 'payable' },
];

/** Every grid name the VAT201 reads, for installing the tags. */
export const UAE_GRID_NAMES = [...new Set(UAE_VAT201_BOXES.flatMap((b) => [...(b.base ?? []), ...(b.tax ?? []), ...(b.adjustment ?? [])].map(([name]) => name)))];
