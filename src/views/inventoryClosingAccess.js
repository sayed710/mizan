import { canWriteModel, readOnlyForApps, writableModelsForApps } from '../models/index.js';

export function inventoryClosingAccess({ user, server, categoryId, productId, warehouseId, locationId }) {
  const allowed = canWriteModel(user, 'account.move', { server }) && (!server || !user || user.isAdmin || !user.apps?.length || (writableModelsForApps(user.apps).has('account.move') && !readOnlyForApps(user.apps)?.has('account.move')));
  const hasValue = (value) => Array.isArray(value) ? value.some((id) => Number(id)) : value != null && value !== '' && value !== 'all';
  return { allowed, filtered: [categoryId, productId, warehouseId, locationId].some(hasValue) };
}
