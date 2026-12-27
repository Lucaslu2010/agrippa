'use strict';

const {demand} = require('./storage.cjs');

const modes = new Set(['off','all','selective']);
// An account has up to 32 devices, including the sender.
const validDevices = ids => Array.isArray(ids) && ids.length <= 31 && new Set(ids).size === ids.length &&
  [...ids].every(id=>typeof id === 'string' && id.trim() === id && id.length > 0 && id.length <= 128 && !/[\x00-\x1f\x7f]/.test(id));

function policyFor(history) {
  const {mode,devices} = history?.syncPolicy || {};
  if (!modes.has(mode) || !validDevices(devices)) return {mode:'off',devices:[]};
  return {mode,devices:[...devices]};
}

function setPolicy(history,{mode,devices} = {}) {
  demand(modes.has(mode) && validDevices(devices));
  history.syncPolicy = {...history.syncPolicy,mode,devices:[...devices]};
}

function supportsSync(row) {
  return !row.textOnly && !row.repairTicketID && (!row.fork || !!row.canonicalBinding);
}

function selectionFor(history,row) {
  const {mode,devices} = policyFor(history);
  const empty = {syncDevices:[],syncOverride:false,syncFolder:false};
  if (mode === 'off' || !supportsSync(row)) return empty;
  if (mode === 'all') return {...empty,syncDevices:devices};
  // Workspace IDs are assigned per conversation, even for the same real path.
  const folders = history.syncPolicy.folders || {};
  const syncFolder = !!row.workspacePath && Object.hasOwn(folders,row.workspacePath);
  const syncOverride = Object.hasOwn(row,'syncTargets');
  const ids = syncOverride ? row.syncTargets : syncFolder ? folders[row.workspacePath] : [];
  return {syncDevices:validDevices(ids) ? [...ids] : [],syncOverride,syncFolder};
}

function devicesFor(history,row) {
  return selectionFor(history,row).syncDevices;
}

function setTargets(history,row,{devices,scope} = {}) {
  demand(policyFor(history).mode === 'selective' && supportsSync(row) && validDevices(devices));
  if (scope === 'conversation') {
    row.syncTargets = [...devices]; // An empty selection explicitly overrides the folder.
    return;
  }
  if (scope === 'folder') {
    demand(typeof row.workspacePath === 'string' && row.workspacePath,'workspace');
    history.syncPolicy.folders = {...history.syncPolicy.folders,[row.workspacePath]:[...devices]};
  } else demand(scope === 'inherit');
  delete row.syncTargets;
}

module.exports = {policyFor,devicesFor,selectionFor,setPolicy,setTargets};
