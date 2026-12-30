/*
  ============================================================
  VIRGIN VOYAGES
  SHIP VISIT REPORT
  main.js
  ============================================================

  STABLE MASTER CONTROLLER

  IMPORTANT:
  This version intentionally does NOT depend on reports.js
  for loading Open Reports, Ship Response Reports, or
  Submitted Reports.

  That removes one of the current freeze points.

  FLOW:

    HOME
      |
      +-- CREATE REPORT
      |      |
      |      +-- DEPARTMENT HOME
      |             |
      |             +-- CHECKLIST
      |             |
      |             +-- REPORT SUMMARY
      |             |
      |             +-- SEND TO SHIP REVIEW
      |
      +-- OPEN REPORTS
      |      |
      |      +-- OPEN REPORT
      |
      +-- SHIP RESPONSE REPORT
      |      |
      |      +-- SHIP RESPONSE
      |             |
      |             +-- SUBMITTED
      |
      +-- SUBMITTED REPORTS
             |
             +-- REVIEW REPORT
                    |
                    +-- SAVE PDF
*/

/* Remove credentials accidentally placed in the query string.
   Preserve non-sensitive report-link parameters such as ref, report and token. */
(function removeCredentialsFromAddressBar(){
  try {
    const url = new URL(window.location.href);
    const sensitiveNames = new Set([
      'email', 'password', 'pass', 'login', 'username', 'user',
      'supabase_email', 'supabase_password'
    ]);
    let changed = false;
    for (const key of [...url.searchParams.keys()]) {
      if (sensitiveNames.has(key.toLowerCase())) {
        url.searchParams.delete(key);
        changed = true;
      }
    }
    if (changed) {
      const cleanUrl = url.pathname + (url.search ? url.search : '') + url.hash;
      window.history.replaceState(window.history.state, document.title, cleanUrl);
    }
  } catch (error) {
    console.warn('Could not clean sensitive URL parameters:', error);
  }
})();


/* ============================================================
   CORE IMPORTS
============================================================ */

import {
  SECTIONS
} from './data.js';


import {
  startNewReport,
  resetReport,
  loadReport,
  getMeta,
  getState,
  getReviewer,
  setReviewer,
  getReportId,
  setReportId
} from './state.js';


import {
  saveOpenReport,
  getOpenReports,
  getShipReviewReports,
  getSubmittedReports,
  getReport,
  getReportByReference,
  submitShipResponse,
  saveShipboardOpenUpdates,
  setShipboardOpenComment,
  getReportEmailRecipients,
  getAuthContext,
  signInWithPassword,
  signOutUser,
  getPhotoDisplayUrl,
  uploadPhotoDataUrl,
  deleteStoragePhoto,
  supabase,
  migrateEmbeddedPhotosToStorage
} from './supabase.js';


// Photo sources stay in memory as references only; image bytes are requested
// from Supabase only after the user clicks a filename button.
const responsePhotoSources = new Map();
let responsePhotoSequence = 0;
let responsePhotoLightbox = null;
let responsePhotoLightboxImage = null;
let responsePhotoLightboxStatus = null;
let responsePhotoPreviousOverflow = '';
// Uploaded shipboard photos waiting to be attached to the report by the secure RPC.
const pendingShipboardPhotos = new Map();
// Each new shipboard comment is joined to the earlier ones with this invisible separator,
// and split back into separate comment entries whenever the report is displayed.
const SHIP_COMMENT_SEPARATOR = '\n\u2063\n';
// Shipboard photo file names are stored as  <login email> + mark + <file name>  so the
// uploader survives the database save. The e-mail part is hidden when names are shown.
const SHIP_PHOTO_OWNER_MARK = '⁤';

// Ship Focus Requests: several entries per department are kept in one text, separated by the
// invisible comment separator, each starting with the login email of whoever wrote it.
const SHIP_FOCUS_AUTHOR_MARK = '⁤';
function focusEntriesFrom(value){
  const text = typeof value === 'string' ? value : (value?.text || '');
  const fallback = (value && typeof value === 'object') ? (value.email || value.name || 'Ship') : 'Ship';
  return splitShipCommentText(text).map(part => {
    const at = part.indexOf(SHIP_FOCUS_AUTHOR_MARK);
    if(at > 0) return { name: part.slice(0, at).trim() || fallback, text: part.slice(at + 1).trim() };
    return { name: fallback, text: part.trim() };
  }).filter(entry => entry.text);
}
function focusDisplayText(value){
  const raw = typeof value === 'string' ? value : (value?.text || '');
  const entries = focusEntriesFrom(value);
  if(entries.length === 1 && !raw.includes(SHIP_FOCUS_AUTHOR_MARK)) return entries[0].text;
  return entries.map(entry => `${entry.name}: ${entry.text}`).join('\n');
}
function splitShipCommentText(text){
  return String(text ?? '')
    .split(SHIP_COMMENT_SEPARATOR)
    .map(part => part.trim())
    .filter(Boolean);
}

// The database keeps ONE entry per checklist point and labels it with whoever saved last.
// So every shipboard comment is stored as  <login email> + mark + <text>  inside that entry,
// and the real author is read back from the mark when the comments are displayed.
function encodeShipCommentPart(comment){
  const name = String(comment?.name || '').trim() || 'Ship';
  return `${name}${SHIP_FOCUS_AUTHOR_MARK}${String(comment?.text || '').trim()}`;
}
function parseShipCommentPart(part, fallbackName){
  const at = part.indexOf(SHIP_FOCUS_AUTHOR_MARK);
  if(at > 0){
    return { name: part.slice(0, at).trim() || fallbackName, text: part.slice(at + 1).trim() };
  }
  return { name: fallbackName, text: part.trim() };
}

function responsePhotoFilename(photo, index = 0){
  let name = '';
  if(photo && typeof photo === 'object'){
    name = photo.filename || photo.fileName || photo.originalName || photo.name || photo.storagePath || '';
  }else if(typeof photo === 'string' && photo.startsWith('storage://')){
    name = photo.slice('storage://'.length);
  }
  name = String(name || '');
  if(name.includes(SHIP_PHOTO_OWNER_MARK)) name = name.slice(name.indexOf(SHIP_PHOTO_OWNER_MARK) + 1);
  name = name.split(/[?#]/, 1)[0].replace(/\\/g, '/');
  if(name.includes('/')) name = name.slice(name.lastIndexOf('/') + 1);
  try{ name = decodeURIComponent(name); }catch(_error){}
  return name.trim() || `Photo ${String(index + 1).padStart(2, '0')}.jpg`;
}

function photoImageAttributes(photo, index = 0){
  const refId = `response-photo-${++responsePhotoSequence}`;
  responsePhotoSources.set(refId, photo);
  const filename = responsePhotoFilename(photo, index);
  return `data-photo-ref-id="${refId}" data-photo-filename="${escapeHtml(filename)}" aria-label="Open ${escapeHtml(filename)}"`;
}

function ensureResponsePhotoLightbox(){
  if(responsePhotoLightbox && responsePhotoLightbox.isConnected) return;
  if(!document.getElementById('response-photo-lightbox-style')){
    const style = document.createElement('style');
    style.id = 'response-photo-lightbox-style';
    style.textContent = `
      #response-photo-lightbox[hidden]{display:none!important}
      #response-photo-lightbox{position:fixed;inset:0;z-index:10001;display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box;background:rgba(12,5,18,.94)}
      #response-photo-lightbox .response-photo-panel{position:relative;display:flex;align-items:center;justify-content:center;width:100%;height:100%;min-width:0;min-height:0}
      #response-photo-lightbox .response-photo-image{max-width:96vw;max-height:90vh;width:auto;height:auto;object-fit:contain;border-radius:8px;box-shadow:0 8px 40px rgba(0,0,0,.45)}
      #response-photo-lightbox .response-photo-close{position:absolute;top:0;right:0;z-index:2;width:44px;height:44px;border:1px solid #fff;border-radius:50%;background:#fff;color:#3C1053;font-size:30px;line-height:1;cursor:pointer}
      #response-photo-lightbox .response-photo-status{color:#fff;font:600 16px/1.5 Arial,sans-serif;text-align:center;padding:16px;max-width:80vw}
      #response-photo-lightbox .response-photo-status[hidden]{display:none}
      .response-photo-open{display:flex;align-items:center;gap:10px;width:100%;min-height:46px;padding:10px 12px;border:1px solid rgba(60,16,83,.22);border-radius:8px;background:#fff;color:#3C1053;text-align:left;font:600 14px/1.4 Arial,sans-serif;cursor:pointer;overflow-wrap:anywhere}
      .response-photo-open:hover{background:#f7f2fa}
      .response-photo-open .response-photo-hint{margin-left:auto;font-size:11px;font-weight:400;white-space:nowrap;color:#6c5a76}
      @media(max-width:600px){#response-photo-lightbox{padding:10px}#response-photo-lightbox .response-photo-image{max-width:98vw;max-height:86vh}.response-photo-open .response-photo-hint{display:none}}
    `;
    document.head.appendChild(style);
  }
  const overlay=document.createElement('div');
  overlay.id='response-photo-lightbox';
  overlay.hidden=true;
  overlay.setAttribute('role','dialog');
  overlay.setAttribute('aria-modal','true');
  overlay.setAttribute('aria-label','Photo preview');
  const panel=document.createElement('div');
  panel.className='response-photo-panel';
  const close=document.createElement('button');
  close.type='button';
  close.className='response-photo-close';
  close.textContent='×';
  close.setAttribute('aria-label','Close photo preview');
  const status=document.createElement('div');
  status.className='response-photo-status';
  status.textContent='Loading photo…';
  const img=document.createElement('img');
  img.className='response-photo-image';
  img.alt='Enlarged report photo';
  img.hidden=true;
  img.decoding='async';
  panel.append(close,status,img);
  overlay.appendChild(panel);
  document.body.appendChild(overlay);
  const closeLightbox=()=>{
    overlay.hidden=true;
    img.removeAttribute('src');
    img.hidden=true;
    img.onload=null;
    img.onerror=null;
    status.hidden=false;
    status.textContent='Loading photo…';
    document.body.style.overflow=responsePhotoPreviousOverflow;
  };
  close.addEventListener('click',closeLightbox);
  overlay.addEventListener('click',event=>{if(event.target===overlay) closeLightbox();});
  panel.addEventListener('click',event=>{if(event.target===panel) closeLightbox();});
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&!overlay.hidden)closeLightbox();});
  responsePhotoLightbox=overlay;
  responsePhotoLightboxImage=img;
  responsePhotoLightboxStatus=status;
  responsePhotoLightbox._close=closeLightbox;
}

async function openResponsePhoto(photo){
  ensureResponsePhotoLightbox();
  responsePhotoPreviousOverflow=document.body.style.overflow;
  responsePhotoLightbox.hidden=false;
  document.body.style.overflow='hidden';
  responsePhotoLightboxImage.hidden=true;
  responsePhotoLightboxImage.removeAttribute('src');
  responsePhotoLightboxStatus.hidden=false;
  responsePhotoLightboxStatus.textContent='Loading photo…';
  try{
    const url=await getPhotoDisplayUrl(photo);
    if(!url) throw new Error('Photo reference is missing.');
    if(responsePhotoLightbox.hidden) return;
    responsePhotoLightboxImage.onload=()=>{
      responsePhotoLightboxImage.hidden=false;
      responsePhotoLightboxStatus.hidden=true;
    };
    responsePhotoLightboxImage.onerror=()=>{
      responsePhotoLightboxImage.hidden=true;
      responsePhotoLightboxStatus.hidden=false;
      responsePhotoLightboxStatus.textContent='The photo link was created, but the browser could not display the image. Close this preview and retry.';
    };
    responsePhotoLightboxImage.src=url;
    if(responsePhotoLightboxImage.complete&&responsePhotoLightboxImage.naturalWidth>0){
      responsePhotoLightboxImage.hidden=false;
      responsePhotoLightboxStatus.hidden=true;
    }
  }catch(error){
    console.error('Could not open report photo:',error);
    if(!responsePhotoLightbox.hidden){
      responsePhotoLightboxStatus.hidden=false;
      responsePhotoLightboxStatus.textContent='Could not load this photo: ' + String(error?.message || 'unknown photo-access error');
    }
  }
}

async function hydratePhotoElements(root){
  if(!root || typeof root.querySelectorAll !== 'function') return;
  const buttons=[...root.querySelectorAll('button[data-photo-ref-id]')];
  for(const button of buttons){
    if(button.dataset.photoBound==='true') continue;
    button.dataset.photoBound='true';
    button.addEventListener('click',()=>{
      const photo=responsePhotoSources.get(button.dataset.photoRefId);
      if(photo) openResponsePhoto(photo);
    });
  }
}


/* ============================================================
   MODULE CACHE
============================================================ */

let checklistModule = null;

let pdfModule = null;


/* ============================================================
   NAVIGATION STATE
============================================================ */

let checklistReturnScreen =
  'home';


let summaryReturnScreen =
  'checklist';


let currentSubmittedReport =
  null;


let currentShipResponseReport =
  null;


/*
  TRUE when the app was opened from a Ship Visit Report email link.
  In this mode the browser is locked to the Ship Response screen.
*/
let shipResponseLinkMode = false;


/* ============================================================
   ADMIN
============================================================ */

let currentAppRole = null;
let currentAuthUserId = null;
let currentAuthUserEmail = '';
let activeReportRecord = null;
let adminMode = false;
let appBindingsInitialized = false;
let loginFormBound = false;
const storagePhotoUrlCache = new Map();

function isAdmin(){
  return currentAppRole === 'admin';
}

function isReviewer(){
  return currentAppRole === 'reviewer';
}

function isShipboard(){
  return currentAppRole === 'shipboard';
}

function isReportUser(){
  return currentAppRole === 'user';
}

function canDeleteReport(report){
  if(isAdmin()) return true;
  if(!isReportUser()) return false;
  const isOwner = Boolean(
    currentAuthUserId &&
    report?.created_by &&
    String(report.created_by) === String(currentAuthUserId)
  );
  // Shoreside users may also delete a report assigned to them by name,
  // using the explicit authenticated-email-to-reviewer-name mapping below.
  return isOwner || isNamedReviewerForReport(report);
}


// A standard User may edit/submit an OPEN report if they created it or their
// approved login email corresponds to a name in the report's Reviewer field.
// The name-to-email mapping is explicit so a similar/partial name cannot grant access.
const REVIEWER_NAME_ALIASES_BY_EMAIL = Object.freeze({
  'levi.mezick@virginvoyages.com': ['Levi Mezick'],
  'seidy.soderholm@virginvoyages.com': ['Seidy Soderholm'],
  'don.habets@virginvoyages.com': ['Don Habets'],
  'eszter.tary@virginvoyages.com': ['Eszter Tary'],
  'marin.lukin@virginvoyages.com': ['Marin Lukin'],
  'edina.smajic-ic@virginvoyages.com': ['Edina Smajic-IC', 'Edina Smajic IC'],
  'andras.rafajlovics@virginvoyages.com': ['Andras Rafajlovics'],
  'andrew.diclementi@virginvoyages.com': ['Andrew Di Clementi', 'Andrew Diclementi'],
  'jamesadam.noffsinger@virginvoyages.com': ['Adam Noffsinger', 'James Adam Noffsinger'],
  'mycca.argawanon-ic@virginvoyages.com': ['Mycca Argawanon-IC', 'Mycca Argawanon IC']
});

function normalizeReviewerIdentity(value){
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function isNamedReviewerForReport(report){
  if(!isReportUser()) return false;
  const aliases = REVIEWER_NAME_ALIASES_BY_EMAIL[currentAuthUserEmail] || [];
  if(aliases.length === 0) return false;
  const rawReviewerText = [
    report?.reviewer,
    report?.report_data?.meta?.reviewer
  ].filter(Boolean).join(', ');
  const normalizedNames = normalizeReviewerIdentity(rawReviewerText);
  return aliases.some(alias => normalizedNames.includes(normalizeReviewerIdentity(alias)));
}

function canEditReport(report){
  if(isAdmin()) return true;
  // Open reports can be edited by every shoreside user.
  return isReportUser() && String(report?.status || 'open') === 'open';
}

function canEditActiveReport(){
  if(isAdmin()) return true;
  const meta = getMeta() || {};
  const active = activeReportRecord || {};
  const candidate = {
    ...active,
    id: getReportId() || active.id,
    status: active.status || 'open',
    reviewer: meta.reviewer || active.reviewer || '',
    report_data: {
      ...(active.report_data || {}),
      meta: { ...(active.report_data?.meta || {}), ...meta }
    }
  };
  return canEditReport(candidate);
}



/* ============================================================
   SCREENS
============================================================ */

const SCREENS = [
  'login',
  'home',
  'setup',
  'checklist',
  'summary',
  'followups',
  'open',
  'submitted',
  'responses'
];


/* ============================================================
   GLOBAL ADMIN FUNCTION
============================================================ */

window.shipVisitIsAdmin =
function(){

  return Boolean(
    adminMode
  );

};

/* ============================================================
   ADMIN DELETE BUTTON
============================================================ */

function reportDeleteButton(report){
  if(!canDeleteReport(report)) return '';
  const reportId = report?.id;
  if(!reportId) return '';
  return `
    <button
      type="button"
      class="admin-delete"
      data-admin-delete="${escapeHtml(reportId)}"
      style="width:100%;min-height:34px;margin-top:8px;padding:7px 10px;border:1px solid #CC0000;border-radius:7px;background:#FFFFFF;color:#CC0000;font-family:inherit;font-size:9px;font-weight:800;cursor:pointer;"
    >DELETE REPORT</button>
  `;
}

/* ============================================================
   START
============================================================ */

document.addEventListener(
  'DOMContentLoaded',
  initializeApp
);


/* ============================================================
   INITIALIZE AND AUTHENTICATE
============================================================ */

async function initializeApp(){
  console.log('Ship Visit Report starting...');
  window.__SHIP_VISIT_SECTIONS__ = SECTIONS;
  bindLoginForm();

  try{
    const context = await getAuthContext();
    if(!context){
      showScreen('login');
      return;
    }
    if(!['admin','reviewer','user','shipboard'].includes(context.role)){
      await signOutUser().catch(() => {});
      showLoginMessage('This email account is not enabled for Ship Visit Report. Contact the administrator.');
      showScreen('login');
      return;
    }
    await initializeAuthorizedApp(context);
  }catch(error){
    console.error('Authentication check failed:', error);
    showLoginMessage('Could not verify access. Please sign in again. ' + (error?.message || ''));
    showScreen('login');
  }
}

function bindLoginForm(){
  const form = document.getElementById('loginForm');
  if(!form || loginFormBound) return;
  loginFormBound = true;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const email = document.getElementById('loginEmail')?.value || '';
    const password = document.getElementById('loginPassword')?.value || '';
    const button = document.getElementById('loginSubmit');
    if(button){ button.disabled = true; button.textContent = 'SIGNING IN…'; }
    showLoginMessage('');
    try{
      const result = await signInWithPassword(email, password);
      if(result?.error) throw result.error;

      // Confirm the authenticated account has an assigned app role before exposing any app screens.
      const context = await getAuthContext();
      if(!context || !['admin','reviewer','user','shipboard'].includes(context.role)){
        await signOutUser().catch(() => {});
        throw new Error('This account is not enabled for Ship Visit Report. Contact the administrator.');
      }
      const passwordField = document.getElementById('loginPassword');
      if(passwordField) passwordField.value = '';
      await initializeAuthorizedApp(context);
    }catch(error){
      console.error('Password sign-in failed:', error);
      showLoginMessage(error?.message || 'Could not sign in. Check your email and password, then try again.');
    }finally{
      if(button){ button.disabled = false; button.textContent = 'SIGN IN'; }
    }
  });
}

function showLoginMessage(message){
  const element = document.getElementById('loginError');
  if(element){
    element.textContent = String(message || '');
    element.style.display = message ? 'block' : 'none';
  }
}

async function initializeAuthorizedApp(context){
  if(!context || !['admin','reviewer','user','shipboard'].includes(context.role)){
    showScreen('login');
    return;
  }
  currentAppRole = context.role;
  currentAuthUserId = context.user?.id || null;
  currentAuthUserEmail = String(context.user?.email || '').trim().toLowerCase();
  adminMode = isAdmin();
  applyRoleUI();

  if(!appBindingsInitialized){
    setupDefaultDate();
    bindAdminButton();
    bindHomeButtons();
    bindCreateReport();
    bindChecklistButtons();
    
    bindSummaryButtons();
    bindFollowUpButtons();
    bindPDFButtons();
    bindHeaderBackButtons();
    bindPhotoMigrationButton();
    appBindingsInitialized = true;
  }

  updateAdminButton();
  if(!handleDirectShipResponseLink()) showScreen('home');
  console.log('Ship Visit Report ready for role:', currentAppRole);
}

function applyRoleUI(){
  // Admins and standard report Users can create. Shipboard can view Open reports only.
  const mayCreateReports = isAdmin() || isReportUser();
  const createCard = document.getElementById('createReport');
  if(createCard) createCard.style.display = mayCreateReports ? '' : 'none';
  const openCard = document.getElementById('openReport');
  if(openCard) openCard.style.display = (isAdmin() || isReportUser() || isReviewer() || isShipboard()) ? '' : 'none';
  ['submittedReports','shipResponseReport'].forEach(id => {
    const element = document.getElementById(id);
    if(element) element.style.display = '';
  });
  const migration = document.getElementById('migratePhotosButton');
  if(migration) migration.style.display = isAdmin() ? '' : 'none';
  /* Create the button here if index.html does not have it, so main.js alone is enough. */
  let backupAll = document.getElementById('backupAllBtn');
  const submittedList = document.getElementById('reportList');
  if(!backupAll && submittedList && submittedList.parentNode){
    backupAll = document.createElement('button');
    backupAll.type = 'button';
    backupAll.id = 'backupAllBtn';
    backupAll.className = 'btn-secondary';
    backupAll.style.cssText = 'display:none;margin-bottom:14px';
    backupAll.textContent = 'BACK UP ALL SUBMITTED REPORTS TO DRIVE';
    submittedList.parentNode.insertBefore(backupAll, submittedList);
    backupAll.addEventListener('click', backupAllSubmittedReportsToDrive);
  }
  if(backupAll) backupAll.style.display = (isAdmin() && BACKUP_ALL_ALLOWED_EMAILS.includes(currentAuthUserEmail)) ? '' : 'none';
  const roleLabel = document.getElementById('authRoleLabel');
  if(roleLabel){
    roleLabel.textContent = isAdmin()
      ? 'SIGNED IN • ADMIN'
      : isShipboard()
        ? 'SIGNED IN • SHIPBOARD'
        : isReportUser()
          ? 'SIGNED IN • SHORESIDE'
          : 'SIGNED IN • REVIEWER';
  }
}


/* ============================================================
   SHIP-ONLY EMAIL MODE
============================================================ */

function applyShipOnlyUI(){

  if(
    !shipResponseLinkMode
  ){

    return;

  }


  /* Hide Home cards and Admin control if present. */
  [
    'createReport',
    'openReport',
    'submittedReports',
    'shipResponseReport'
  ].forEach(
    id => {

      const element =
        document.getElementById(id);

      if(element){
        element.style.display = 'none';
      }

    }
  );


  /* Hide all report navigation buttons/back buttons. */
  [
    'setupHeaderBack',
    'checklistHeaderBack',
    'summaryHeaderBack',
    'followupsHeaderBack',
    'openHeaderBack',
    'submittedHeaderBack',
    'responsesHeaderBack',
    'responsesHomeBtn'
  ].forEach(
    id => {

      const element =
        document.getElementById(id);

      if(element){
        element.style.display = 'none';
      }

    }
  );

}


/* ============================================================
   DIRECT SHIP RESPONSE LINK
============================================================ */

function handleDirectShipResponseLink(){

  const params =
    new URLSearchParams(
      window.location.search
    );

  const reportRef =
    String(
      params.get('ref') ||
      ''
    ).trim();

  const reportId =
    String(
      params.get('report') ||
      params.get('reportId') ||
      ''
    ).trim();

  if (!reportRef && !reportId) {
    return false;
  }

  shipResponseLinkMode = true;

  applyShipOnlyUI();

  showScreen('responses');

  /*
    The email link contains both report and token.
    The token is intentionally not exposed to the normal
    application state. A later server-side validation step
    can enforce the token before allowing a public response.
  */

  window.__SHIP_RESPONSE_LINK__ = {
    reportId,
    reportRef,
    token: params.get('token') || ''
  };

  /*
    Open the report after the normal startup bindings exist.
    This keeps the existing app flow intact for normal users.
  */

  Promise.resolve()
    .then(async function(){

      try {

        const result =
          await withTimeout(
            reportRef
              ? getReportByReference(reportRef)
              : getReport(reportId),
            15000,
            'Loading linked report timed out.'
          );

        if (
          !result ||
          !result.success ||
          !result.data
        ) {

          throw (
            result?.error ||
            new Error(
              'This report could not be opened.'
            )
          );

        }

        const report =
          result.data;

        if (
          report.status !==
          'ship_review'
        ) {

          showScreen('home');

          alert(
            'This Ship Visit Report is no longer waiting for ship response.'
          );

          return;

        }

        openShipResponseReport(
          report
        );

        showScreen(
          'responses'
        );

      } catch (error) {

        console.error(
          'Direct Ship Response Link:',
          error
        );

        showScreen('home');

        showError(
          'Could not open the report from the email link.',
          error
        );

      }

    });

  return true;

}


/* ============================================================
   SAFE MODULE LOADERS
============================================================ */

async function getChecklistModule(){

  if(
    checklistModule
  ){

    return checklistModule;

  }


  try{

    checklistModule =
      await import(
        './checklist.js'
      );


    return checklistModule;

  }catch(error){

    console.error(
      'checklist.js:',
      error
    );


    showError(
      'Checklist module could not be loaded.',
      error
    );


    return null;

  }

}


async function getPDFModule(){

  if(
    pdfModule
  ){

    return pdfModule;

  }


  try{

    pdfModule =
      await import(
        './pdf.js'
      );


    return pdfModule;

  }catch(error){

    console.error(
      'pdf.js:',
      error
    );


    showError(
      'PDF module could not be loaded.',
      error
    );


    return null;

  }

}


/* ============================================================
   SCREEN NAVIGATION
============================================================ */

export function showScreen(
  screen
){

  let target =
    SCREENS.includes(
      screen
    )
      ? screen
      : 'home';

  if(!currentAppRole && target !== 'login') target = 'login';
  if(isReviewer() && ['setup','checklist','review'].includes(target)) target = 'home';
  if(isShipboard() && ['setup','checklist','review','followups'].includes(target)) target = 'home';

  /*
    A direct Ship Response link may only display the responses screen.
    All normal application navigation is blocked in this mode.
  */
  if(
    shipResponseLinkMode &&
    target !== 'responses'
  ){

    target = 'responses';

  }


  SCREENS.forEach(
    id => {

      const element =
        document.getElementById(
          id
        );


      if(
        !element
      ){

        return;

      }


      if(
        id === target
      ){

        element.classList.remove(
          'hidden'
        );


        element.style.display =
          '';

      }else{

        element.classList.add(
          'hidden'
        );


        element.style.display =
          'none';

      }

    }
  );


  if(target === 'checklist') updateSubmitReportButton();

  window.scrollTo(
    0,
    0
  );

}


/* ============================================================
   CLICK HELPER
============================================================ */

function bindClick(
  id,
  handler
){

  const element =
    document.getElementById(
      id
    );


  if(
    !element
  ){

    return;

  }


  element.addEventListener(
    'click',
    handler
  );

}


/* ============================================================
   HOME
============================================================ */

function bindHomeButtons(){

  bindClick(
    'createReport',
    function(){

      clearSetupFields();

      setupDefaultDate();

      currentSubmittedReport =
        null;

      checklistReturnScreen =
        'setup';

      summaryReturnScreen =
        'checklist';

      showScreen(
        'setup'
      );

    }
  );


  bindClick(
    'openReport',
    async function(){

      showScreen(
        'open'
      );


      await loadOpenReportsScreen();

    }
  );


  bindClick(
    'submittedReports',
    async function(){

      showScreen(
        'submitted'
      );


      await loadSubmittedReportsScreen();

    }
  );


  bindClick(
    'shipResponseReport',
    async function(){

      /*
        IMPORTANT:
        Show the page first.
        The Back button is therefore immediately available.
      */

      showScreen(
        'responses'
      );


      await loadShipResponsesScreen();

    }
  );


  bindClick(
    'setupHome',
    function(){

      showScreen(
        'home'
      );

    }
  );


  bindClick(
    'openHomeBtn',
    function(){

      showScreen(
        'home'
      );

    }
  );


  bindClick(
    'reportsHomeBtn',
    function(){

      showScreen(
        'home'
      );

    }
  );


  bindClick(
    'responsesHomeBtn',
    function(){

      showScreen(
        'home'
      );

    }
  );


  bindClick(
    'followupsHomeBtn',
    function(){

      showScreen(
        'home'
      );

    }
  );

}


/* ============================================================
   SETUP
============================================================ */

function bindCreateReport(){

  /* "+ Add another reviewer" shows the 2nd and then the 3rd reviewer drop-down. */
  const addReviewerButton = document.getElementById('addReviewerBtn');
  if(addReviewerButton){
    addReviewerButton.addEventListener('click', function(){
      const next = ['reviewer2','reviewer3'].find(id => {
        const wrap = document.getElementById(id + 'Field');
        return wrap && wrap.style.display === 'none';
      });
      if(next) document.getElementById(next + 'Field').style.display = '';
      const remaining = ['reviewer2','reviewer3'].some(id => document.getElementById(id + 'Field')?.style.display === 'none');
      if(!remaining) addReviewerButton.style.display = 'none';
    });
  }

  bindClick(
    'startBtn',
    handleStartReport
  );

}


function clearSetupFields(){

  ['reviewer2Field','reviewer3Field'].forEach(id => {
    const wrap = document.getElementById(id);
    if(wrap) wrap.style.display = 'none';
  });
  const addReviewerButton = document.getElementById('addReviewerBtn');
  if(addReviewerButton) addReviewerButton.style.display = '';

  [
    'ship',
    'dateOn',
    'dateOff',
    'reviewer',
    'reviewer2',
    'reviewer3'

  ].forEach(
    id => {

      const element =
        document.getElementById(
          id
        );


      if(
        element
      ){

        element.value =
          '';

      }

    }
  );

}


function setupDefaultDate(){

  const element =
    document.getElementById(
      'dateOn'
    );


  if(
    element &&
    !element.value
  ){

    element.value =
      new Date()
        .toISOString()
        .slice(
          0,
          10
        );

  }

}


/* ============================================================
   CREATE REPORT
============================================================ */

async function handleStartReport(){

  if(!isAdmin() && !isReportUser()){ alert('Admin or Shoreside access is required to create reports.'); return; }

  const ship =
    document
      .getElementById(
        'ship'
      )
      ?.value
      .trim() ||
    '';


  const dateOn =
    document
      .getElementById(
        'dateOn'
      )
      ?.value ||
    '';


  const dateOff =
    document
      .getElementById(
        'dateOff'
      )
      ?.value ||
    '';


  /* One to three reviewers (several people can visit the ship together), saved as "A, B, C". */
  const reviewer =
    ['reviewer','reviewer2','reviewer3']
      .map(id => String(document.getElementById(id)?.value || '').trim())
      .filter((name, index, all) => name && all.indexOf(name) === index)
      .join(', ');


  if(
    !ship
  ){

    alert(
      'Please enter the ship.'
    );


    return;

  }


  if(
    !reviewer
  ){

    alert(
      'Please enter the reviewer.'
    );


    return;

  }


  try{

    startNewReport({

      ship,

      dateOn,

      dateOff,

      reviewer

    });


    checklistReturnScreen =
      'setup';


    summaryReturnScreen =
      'checklist';


    /*
      Create database record first.
    */

    const result =
      await withTimeout(
        saveOpenReport({

          reportId:null,

          meta:
            getMeta(),

          state:
            getState()

        }),
        15000,
        'Creating report timed out.'
      );


    if(
      !result ||
      !result.success ||
      !result.data
    ){

      throw (
        result?.error ||
        new Error(
          'Could not create the report.'
        )
      );

    }


    setReportId(
      result.data.id
    );
    activeReportRecord = result.data;


    const checklist =
      await getChecklistModule();


    if(
      !checklist
    ){

      return;

    }


    if(
      typeof checklist.updateChecklistHeader ===
      'function'
    ){

      checklist.updateChecklistHeader();

    }


    checklist.renderChecklist();


    showScreen(
      'checklist'
    );


    showToast(
      'OPEN REPORT CREATED'
    );

  }catch(error){

    console.error(
      'handleStartReport:',
      error
    );


    showError(
      'Could not create the report.',
      error
    );

  }

}


/* ============================================================
   SAVE CURRENT REPORT
============================================================ */

// Last reason a save failed, so alerts can show the real message instead of a generic one.
let lastSaveError = null;
function saveFailureDetail(){
  const message = String(lastSaveError?.message || lastSaveError?.details || '').trim();
  return message ? `\n\n${message}` : '';
}

async function saveCurrentReport(){
  lastSaveError = null;

  const reportId =
    getReportId();


  if(
    !reportId
  ){

    return false;

  }

  if(!canEditActiveReport()){
    alert('You can only edit reports you created or Open reports that list your name as Reviewer.');
    return false;
  }


  try{

    const result =
      await withTimeout(
        saveOpenReport({

          reportId,

          meta:
            getMeta(),

          state:
            getState()

        }),
        60000,
        'Saving the report timed out after 60 seconds.'
      );


    if(result?.success && result.data){
      activeReportRecord = result.data;
    }
    if(!result?.success) lastSaveError = result?.error || new Error('The save was not accepted.');

    return Boolean(
      result &&
      result.success
    );

  }catch(error){

    console.error(
      'saveCurrentReport:',
      error
    );
    lastSaveError = error;


    return false;

  }

}


/* ============================================================
   CHECKLIST BUTTONS
============================================================ */

function bindChecklistButtons(){

  bindClick(
    'summaryBtn',
    async function(){

      const saved =
        await saveCurrentReport();


      if(
        !saved
      ){

        alert(
          'Could not save the report.' + saveFailureDetail()
        );


        return;

      }


      summaryReturnScreen =
        'checklist';


      renderCurrentReportSummary(
        {
          id:
            getReportId(),

          ship:
            getMeta().ship,

          date_on:
            getMeta().dateOn,

          date_off:
            getMeta().dateOff,

          reviewer:
            getMeta().reviewer,

          report_data:{

            meta:
              getMeta(),

            state:
              getState()

          }

        }
      );


      setSummaryMode(
        false
      );


      showScreen(
        'summary'
      );

    }
  );


  bindClick('submitReportBtn', submitReportFinal);
  bindClick('backupAllBtn', backupAllSubmittedReportsToDrive);

  bindClick(
    'shipReviewBtn',
    async function(){

      await openShipReview();

    }
  );


  const reviewer =
    document.getElementById(
      'hdrReviewer'
    );


  if(
    reviewer
  ){

    reviewer.addEventListener(
      'change',
      async function(
        event
      ){

        setReviewer(
          event.target.value
        );


        await saveCurrentReport();

      }
    );

  }

}


/* ============================================================
   OPEN SHIP REVIEW
============================================================ */

/* ============================================================
   DRIVE BACKUP: every submitted report is also saved as a PDF in Google Drive
   (folder "Ship Visit Reports - Backup"), through the Apps Script in DriveBackup.gs.
   Paste the Web app URL of that script below. While it is empty, nothing is uploaded.
============================================================ */

// Only this login sees the one-time "back up all" button.
const BACKUP_ALL_ALLOWED_EMAILS = ['aleksei.sologubov-ic@virginvoyages.com'];
const BACKUP_URL = 'https://script.google.com/macros/s/AKfycbxzDVFUrHgR-kdmkR8x9P-F1F0iNGApPh5UxqnUO-QEn5jSrwfxs8iaNEshdXAiZOlD/exec';
const BACKUP_SECRET = 'BhV-lBlwiv0pArbFgofGyGQgmRY6Ys2K';

async function backupSubmittedReportToDrive(reportId){
  if(!BACKUP_URL || !reportId) return { skipped:true };
  let pdfUrl = '';
  try{
    const fresh = await getReport(reportId);
    const stored = fresh?.success ? fresh.data : null;
    if(!stored?.report_data?.state) throw new Error('The submitted report could not be loaded.');
    const meta = {
      ...(stored.report_data.meta || {}),
      ship: stored.ship || stored.report_data.meta?.ship || '',
      dateOn: stored.date_on || stored.report_data.meta?.dateOn || '',
      dateOff: stored.date_off || stored.report_data.meta?.dateOff || '',
      reviewer: stored.reviewer || stored.report_data.meta?.reviewer || ''
    };
    const pdf = await getPDFModule();
    if(!pdf) throw new Error('The PDF module could not be loaded.');
    const result = await pdf.generatePDF({ preview: true, state: stored.report_data.state, meta });
    if(!result || !result.url) throw new Error('The PDF could not be created.');
    pdfUrl = result.url;

    const blob = await (await fetch(pdfUrl)).blob();
    const pdfBase64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
      reader.onerror = () => reject(reader.error || new Error('Could not read the PDF.'));
      reader.readAsDataURL(blob);
    });

    const fileName = `${meta.ship || 'Ship'} - ${meta.dateOn || ''} to ${meta.dateOff || ''} - Ship Visit Report.pdf`;
    /* text/plain keeps this a simple request, so the browser does not block it. */
    await fetch(BACKUP_URL, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        secret: BACKUP_SECRET,
        reportId,
        ship: meta.ship,
        reviewer: meta.reviewer,
        submittedAt: stored.submitted_at || new Date().toISOString(),
        fileName,
        pdfBase64
      })
    });
    return { success:true };
  }catch(error){
    console.error('Drive backup failed:', error);
    return { success:false, error };
  }finally{
    if(pdfUrl) URL.revokeObjectURL(pdfUrl);
  }
}


async function backupAllSubmittedReportsToDrive(){
  const button = document.getElementById('backupAllBtn');
  if(!BACKUP_URL){
    alert('The Drive backup is not connected yet. Add the Apps Script Web app URL to BACKUP_URL in main.js first.');
    return;
  }
  const list = await getSubmittedReports();
  const reports = list?.success ? list.data : [];
  if(!reports.length){ alert('There are no submitted reports to back up.'); return; }
  if(!window.confirm(`Save a PDF copy of all ${reports.length} submitted reports to the Google Drive backup folder?\n\nThis can take a few minutes. Keep this page open.`)) return;
  if(button) button.disabled = true;
  let done = 0;
  const failed = [];
  for(const report of reports){
    if(button) button.textContent = `BACKING UP ${done + failed.length + 1} OF ${reports.length}…`;
    const result = await backupSubmittedReportToDrive(report.id);
    if(result?.success) done += 1; else failed.push(`${report.ship || 'Report'} ${report.date_on || ''}`);
  }
  if(button){
    button.disabled = false;
    button.textContent = 'BACK UP ALL SUBMITTED REPORTS TO DRIVE';
  }
  alert(
    `${done} of ${reports.length} reports were sent to the Drive backup folder.` +
    (failed.length ? `\n\nCould not prepare:\n${failed.join('\n')}` : '') +
    '\n\nCheck the folder "Ship Visit Reports - Backup" in Google Drive.'
  );
}


/* "Submit Report" appears on the checklist after the report was sent to Ship Review. */
function updateSubmitReportButton(){
  const button = document.getElementById('submitReportBtn');
  if(!button) return;
  const record = activeReportRecord || {};
  const sent = Boolean(record.submitted_at) && String(record.status || 'open') === 'open';
  const isCreator = Boolean(currentAuthUserId && record.created_by && String(record.created_by) === String(currentAuthUserId));
  const visible = sent && isCreator && !isShipboard();
  button.style.display = visible ? '' : 'none';
  const gap = document.getElementById('submitReportGap');
  if(gap) gap.style.display = visible ? '' : 'none';
}

async function submitReportFinal(){
  const reportId = getReportId();
  if(!reportId){ alert('No active report was found.'); return; }
  const button = document.getElementById('submitReportBtn');
  if(!window.confirm('Submit this report?\n\nIt will leave Open Reports and move to Submitted Reports.')) return;
  if(button) button.disabled = true;
  try{
    const saved = await saveOpenReport({ reportId, meta: getMeta(), state: getState() });
    if(!saved || !saved.success){
      throw saved?.error || new Error('Could not save the report before submitting.');
    }
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('ship_visit_reports')
      .update({ status: 'submitted', submitted_at: now, updated_at: now })
      .eq('id', reportId)
      .eq('status', 'open')
      .select()
      .maybeSingle();
    if(error) throw error;
    if(!data){
      throw new Error('The report was not submitted. Your account may not be allowed to submit this report.');
    }
    showToast('REPORT SUBMITTED');
    showScreen('submitted');
    await loadSubmittedReportsScreen();
    /* Backup copy to Google Drive. A failure here never undoes the submit. */
    if(BACKUP_URL){
      showToast('Saving a backup copy to Google Drive…');
      const backup = await backupSubmittedReportToDrive(reportId);
      showToast(backup?.success ? 'Backup saved to Google Drive' : 'Report submitted, but the Drive backup failed');
    }
  }catch(error){
    console.error('submitReportFinal:', error);
    showError('The report could not be submitted.', error);
  }finally{
    if(button) button.disabled = false;
  }
}


async function openShipReview(){

  if(!isAdmin() && !canEditActiveReport()){ alert('You can send a report to Ship Review only if you created it or your name is listed as Reviewer on this Open report.'); return; }

  const saved = await saveCurrentReport();
  if(!saved){
    alert('Could not save the report.' + saveFailureDetail());
    return;
  }

  const reportId = getReportId();
  if(!reportId){ alert('No active report was found.'); return; }

  /* Only the person who created the report may submit it. */
  let createdBy = '';
  let userId = '';
  try{
    const { data: ownerRow } = await supabase.from('ship_visit_reports').select('created_by').eq('id', reportId).maybeSingle();
    createdBy = ownerRow?.created_by || '';
    const { data: authData } = await supabase.auth.getUser();
    userId = authData?.user?.id || '';
  }catch(_error){}
  if(!userId || !createdBy || String(userId) !== String(createdBy)){
    alert('Only the person who created this report can submit it.');
    return;
  }

  /* At least one checked checklist point is required. */
  const reportState = getState() || {};
  let checkedCount = 0;
  SECTIONS.forEach(section => section.items.forEach((_text, index) => {
    if(reportState[`${section.id}__${index}`]?.checked) checkedCount += 1;
  }));
  if(checkedCount === 0){
    alert('Please check at least one checklist point before submitting the report.');
    return;
  }

  const submitButton = document.getElementById('shipReviewBtn');

  /* 1) Who receives the email: ship-side users of this ship (To) and shoreside users (CC). */
  const mail = { to: [], cc: [], error: '' };
  if(submitButton) submitButton.disabled = true;
  try{
    const recipients = await getReportEmailRecipients(reportId);
    if(recipients?.success){
      mail.to = uniqueEmails(recipients.data?.to);
      const alreadyListed = new Set(mail.to);
      mail.cc = uniqueEmails([...(recipients.data?.cc || []), ...ALWAYS_CC_EMAILS])
        .filter(email => email !== currentAuthUserEmail && !alreadyListed.has(email));
    }else{
      mail.error = String(recipients?.error?.message || 'unknown error');
    }
  }catch(error){
    mail.error = String(error?.message || 'unknown error');
  }finally{
    if(submitButton) submitButton.disabled = false;
  }

  /* 2) Write the email now, while the report is still loaded. */
  let gmailUrl = '';
  if(mail.to.length){
    try{
      const draft = buildShipHandoverEmail(reportId);
      gmailUrl = buildGmailComposeUrl({ to: mail.to, cc: mail.cc, subject: draft.subject, body: draft.body });
    }catch(error){
      console.error('Could not write the ship handover email:', error);
      mail.to = [];
      mail.error = String(error?.message || 'the email text could not be written');
    }
  }

  /* 3) Tell the user what will happen. Confirming opens Gmail right away. */
  const choice = await showShipEmailDialog({
    ship: getMeta()?.ship || '',
    to: mail.to,
    cc: mail.cc,
    error: mail.error,
    gmailUrl
  });
  if(!choice.proceed) return;

  /* 4) Mark the report as sent to Ship Review. It stays in Open Reports. */
  try{
    const finalSave = await saveOpenReport({ reportId, meta: getMeta(), state: getState() });
    if(!finalSave || !finalSave.success){
      throw finalSave?.error || new Error('Could not save the report before sending.');
    }
    const now = new Date().toISOString();
    const { data: updated, error: updateError } = await supabase
      .from('ship_visit_reports')
      .update({ submitted_at: now })
      .eq('id', reportId)
      .eq('status', 'open')
      .select()
      .maybeSingle();
    if(updateError) throw updateError;
    if(!updated){
      throw new Error('The report was not sent. Your account may not be allowed to update this report.');
    }
    activeReportRecord = { ...(activeReportRecord || {}), ...updated };
    showToast('SENT TO SHIP REVIEW');
    showScreen('open');
    await loadOpenReportsScreen();
  }catch(error){
    console.error('openShipReview send:', error);
    showError(
      'Could not send the report to Ship Review.' +
      (choice.gmailOpened ? '\n\nThe Gmail tab is only a draft. Close it without sending.' : ''),
      error
    );
    return;
  }

  /* 5) The browser blocked the Gmail window: one click opens it. */
  if(choice.popupBlocked && gmailUrl){
    showGmailReadyDialog(gmailUrl);
  }

}


/* ============================================================
   SEND TO SHIP REVIEW: EMAIL THE SHIP TEAM THROUGH GMAIL

   When the report is sent to Ship Review, the user is told that an
   email to the ship team will be prepared, and their own Gmail opens
   with:
     To : the ship-side (shipboard) users of this ship
     CC : the shoreside users
   The user reads the email and presses Send in Gmail.
============================================================ */

// Addresses that are always copied on the Ship Review email (in addition to the shoreside team).
const ALWAYS_CC_EMAILS = ['aleksei.sologubov@virginvoyages.com'];

function uniqueEmails(list){
  const seen = new Set();
  const result = [];
  (Array.isArray(list) ? list : []).forEach(value => {
    const email = String(value || '').trim().toLowerCase();
    if(email && !seen.has(email)){
      seen.add(email);
      result.push(email);
    }
  });
  return result;
}

// 2026-10-13 -> "13 Oct 2026" (no time-zone shift; anything else is shown as typed).
function formatEmailDate(value){
  const text = String(value || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if(!match) return text;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if(Number.isNaN(date.getTime())) return text;
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

// The automatic message that opens in Gmail. The user can still edit it before sending.
function buildShipHandoverEmail(reportId){
  const meta = getMeta() || {};
  const state = getState() || {};
  const ship = String(meta.ship || 'the ship').trim();
  const reportName = `${ship} Ship Visit Report`;
  const fromDate = formatEmailDate(meta.dateOn);
  const toDate = formatEmailDate(meta.dateOff);
  const dates = fromDate && toDate ? `${fromDate} to ${toDate}` : (fromDate || toDate);
  const followUps = Object.values(state).filter(item => item && item.followUpNeeded).length;
  const link = `${window.location.origin}${window.location.pathname}?report=${encodeURIComponent(reportId)}`;

  const subject = `Ship Visit Report ready for review - ${ship}${dates ? ` (${dates})` : ''}`;

  const lines = [
    `Hello ${ship} team,`,
    '',
    'The Ship Visit Report is ready for your review.',
    '',
    `Report: ${reportName}`
  ];
  if(meta.reviewer) lines.push(`Reviewer: ${meta.reviewer}`);
  if(dates) lines.push(`Visit dates: ${dates}`);
  if(followUps) lines.push(`Follow-up points needing a ship response: ${followUps}`);
  lines.push(
    '',
    'Please sign in with your Ship Visit Report login to review the findings and add your responses:',
    link,
    '',
    'Thank you,'
  );
  return { subject, body: lines.join('\n') };
}

function buildGmailComposeUrl({ to, cc, subject, body }){
  const encodeList = list => list.map(email => encodeURIComponent(email)).join(',');
  const parts = [
    'view=cm',
    'fs=1',
    'tf=1',
    `to=${encodeList(to)}`,
    cc.length ? `cc=${encodeList(cc)}` : '',
    `su=${encodeURIComponent(subject)}`,
    `body=${encodeURIComponent(body)}`
  ].filter(Boolean);
  return `https://mail.google.com/mail/?${parts.join('&')}`;
}

function createModalOverlay(label){
  const overlay = document.createElement('div');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', label);
  overlay.style.cssText = 'position:fixed;inset:0;z-index:10002;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;background:rgba(12,5,18,.62);';
  return overlay;
}

const SHIP_EMAIL_CARD_STYLE = 'width:100%;max-width:520px;max-height:90vh;overflow:auto;box-sizing:border-box;padding:22px;border-radius:14px;background:#FFFFFF;color:#1B1B1B;font-family:inherit;box-shadow:0 12px 48px rgba(0,0,0,.35);';
const SHIP_EMAIL_PRIMARY_BUTTON_STYLE = 'flex:1 1 220px;min-height:44px;padding:10px 14px;border:0;border-radius:8px;background:var(--vv-red,#E10A0A);color:#FFFFFF;font:inherit;font-size:12px;font-weight:800;letter-spacing:.03em;text-transform:uppercase;text-align:center;text-decoration:none;cursor:pointer;display:flex;align-items:center;justify-content:center;box-sizing:border-box;';
const SHIP_EMAIL_SECONDARY_BUTTON_STYLE = 'flex:1 1 120px;min-height:44px;padding:10px 14px;border:1px solid var(--vv-squid,#3C1053);border-radius:8px;background:#FFFFFF;color:var(--vv-squid,#3C1053);font:inherit;font-size:12px;font-weight:800;letter-spacing:.03em;text-transform:uppercase;cursor:pointer;box-sizing:border-box;';

// Shown before the report is sent. Resolves { proceed, gmailOpened, popupBlocked }.
// Gmail (with the email already filled in) opens in its own window straight from the confirm click, so the
// browser never blocks it and it does not depend on how long the send takes.
function showShipEmailDialog({ ship, to, cc, error, gmailUrl }){
  return new Promise(resolve => {
    const hasRecipients = to.length > 0 && Boolean(gmailUrl);
    const previousFocus = document.activeElement;
    const overlay = createModalOverlay('Send to Ship Review');

    const listHtml = emails => emails.length
      ? emails.map(email => escapeHtml(email)).join('<br>')
      : '<span style="color:#8A7A94;">none</span>';

    const notice = hasRecipients ? '' : `
      <div style="margin-top:12px;padding:10px 12px;border-left:4px solid #C41425;border-radius:6px;background:#FFF1F2;color:#7A0C16;font-size:12px;line-height:1.5;">
        ${escapeHtml(error
          ? `The email to the ship team could not be prepared (${error}).`
          : `No ship-side users were found for ${ship || 'this ship'}.`)}
        The report will still be sent to Ship Review, but Gmail will not open.
      </div>`;

    overlay.innerHTML = `
      <div style="${SHIP_EMAIL_CARD_STYLE}">
        <div style="font-size:16px;font-weight:800;color:var(--vv-squid,#3C1053);">Send to Ship Review</div>
        <div style="margin-top:8px;font-size:13px;line-height:1.55;">
          The report for <b>${escapeHtml(ship || 'this ship')}</b> will be sent to Ship Review.
          ${hasRecipients
            ? 'An email to the ship team will then open in your Gmail, ready for you to check and send.'
            : ''}
        </div>
        ${hasRecipients ? `
          <div style="margin-top:12px;padding:10px 12px;border:1px solid #E4D8E8;border-radius:8px;background:#FBFAFC;font-size:12px;line-height:1.6;max-height:200px;overflow:auto;">
            <div style="font-weight:800;color:var(--vv-squid,#3C1053);">TO - ship team (${to.length})</div>
            <div style="margin-bottom:8px;overflow-wrap:anywhere;">${listHtml(to)}</div>
            <div style="font-weight:800;color:var(--vv-squid,#3C1053);">CC - shoreside team (${cc.length})</div>
            <div style="overflow-wrap:anywhere;">${listHtml(cc)}</div>
          </div>
          <div style="margin-top:8px;font-size:11px;color:#6C5A76;line-height:1.5;">
            Nothing is emailed until you press Send in Gmail. If a new tab does not open, allow pop-ups for this site.
          </div>` : ''}
        ${notice}
        <div style="display:flex;flex-wrap:wrap;gap:10px;margin-top:16px;">
          <button type="button" data-ship-email-cancel style="${SHIP_EMAIL_SECONDARY_BUTTON_STYLE}">Cancel</button>
          <button type="button" data-ship-email-confirm style="${SHIP_EMAIL_PRIMARY_BUTTON_STYLE}">${hasRecipients ? 'Send to review &amp; open Gmail' : 'Send to review'}</button>
        </div>
      </div>`;

    const finish = result => {
      document.removeEventListener('keydown', onKeydown);
      overlay.remove();
      try{ previousFocus?.focus?.(); }catch(_error){}
      resolve(result);
    };
    const onKeydown = event => {
      if(event.key === 'Escape') finish({ proceed: false });
    };

    overlay.addEventListener('click', event => {
      if(event.target === overlay) finish({ proceed: false });
    });
    overlay.querySelector('[data-ship-email-cancel]').addEventListener('click', () => {
      finish({ proceed: false });
    });
    overlay.querySelector('[data-ship-email-confirm]').addEventListener('click', () => {
      let gmailOpened = false;
      let popupBlocked = false;
      if(hasRecipients){
        try{
          // A separate, compose-sized window; the same name reuses it if the user sends again.
          const width = Math.min(1000, window.screen?.availWidth || 1000);
          const height = Math.min(820, window.screen?.availHeight || 820);
          const left = Math.max(0, Math.round(((window.screen?.availWidth || width) - width) / 2));
          const top = Math.max(0, Math.round(((window.screen?.availHeight || height) - height) / 2));
          const mailWindow = window.open(
            gmailUrl,
            'shipVisitReportEmail',
            `popup=yes,width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes`
          );
          gmailOpened = Boolean(mailWindow);
          popupBlocked = !mailWindow;
          try{ if(mailWindow) mailWindow.opener = null; }catch(_error){}
        }catch(_error){
          popupBlocked = true;
        }
      }
      finish({ proceed: true, gmailOpened, popupBlocked });
    });

    document.addEventListener('keydown', onKeydown);
    document.body.appendChild(overlay);
    overlay.querySelector('[data-ship-email-confirm]').focus();
  });
}

// Fallback when the browser blocked the new tab: one click opens Gmail.
function showGmailReadyDialog(url){
  const overlay = createModalOverlay('Open Gmail');
  overlay.innerHTML = `
    <div style="${SHIP_EMAIL_CARD_STYLE}">
      <div style="font-size:16px;font-weight:800;color:var(--vv-squid,#3C1053);">Report sent to Ship Review</div>
      <div style="margin-top:8px;font-size:13px;line-height:1.55;">
        Your browser blocked the Gmail tab. Click the button to open the email to the ship team.
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:10px;margin-top:16px;">
        <button type="button" data-gmail-close style="${SHIP_EMAIL_SECONDARY_BUTTON_STYLE}">Close</button>
        <a data-gmail-open href="${escapeHtml(url)}" target="_blank" rel="noopener" style="${SHIP_EMAIL_PRIMARY_BUTTON_STYLE}">Open Gmail</a>
      </div>
    </div>`;
  const close = () => overlay.remove();
  overlay.addEventListener('click', event => { if(event.target === overlay) close(); });
  overlay.querySelector('[data-gmail-close]').addEventListener('click', close);
  overlay.querySelector('[data-gmail-open]').addEventListener('click', () => setTimeout(close, 0));
  document.body.appendChild(overlay);
}


/* ============================================================
   REVIEW
============================================================ */

async function returnToChecklist(){

  const checklist =
    await getChecklistModule();


  if(
    !checklist
  ){

    return;

  }


  if(
    typeof checklist.updateChecklistHeader ===
    'function'
  ){

    checklist.updateChecklistHeader();

  }


  checklist.renderChecklist();


  showScreen(
    'checklist'
  );

}


/* ============================================================
   SUMMARY
============================================================ */

function bindSummaryButtons(){

  bindClick(
    'summaryBackToReportBtn',
    async function(){

      await returnToChecklist();

    }
  );


  bindClick(
    'summarySubmitBtn',
    async function(){

      await openShipReview();

    }
  );


  bindClick(
    'summaryBackToSubmittedBtn',
    async function(){

      const returnToOpen = summaryReturnScreen === 'open';
      showScreen(returnToOpen ? 'open' : 'submitted');
      if(returnToOpen){
        await loadOpenReportsScreen();
      }else{
        await loadSubmittedReportsScreen();
      }

    }
  );


  bindClick(
    'summaryPdfBtn',
    async function(){

      if(
        !currentSubmittedReport
      ){

        alert(
          'No submitted report selected.'
        );


        return;

      }


      // Open / in-review reports: REVIEW REPORT shows the full PDF (shipboard + shoreside,
      // all points and photos) right here, with a way back to the points.
      if(String(currentSubmittedReport?.status || 'open') !== 'submitted'){
        try{
          const fresh = currentSubmittedReport?.id ? await getReport(currentSubmittedReport.id) : null;
          const reportForPdf = fresh?.success && fresh.data ? fresh.data : currentSubmittedReport;
          loadReport(reportForPdf);
          const container = document.getElementById('report-overall-content');
          if(!container) return;
          const back = () => openReadOnlyReport(reportForPdf, summaryReturnScreen);
          await renderSubmittedReportPdf(container, reportForPdf, { title: 'REVIEW REPORT', onBack: back });
        }catch(error){
          console.error('summaryPdfBtn review:', error);
          showError('Could not open the review.', error);
        }
        return;
      }


      const pdf =
        await getPDFModule();


      if(
        !pdf
      ){

        return;

      }


      try{

        loadReport(
          currentSubmittedReport
        );


        await pdf.generatePDF();

      }catch(error){

        console.error(
          'summaryPdfBtn:',
          error
        );


        showError(
          'Could not save PDF.',
          error
        );

      }

    }
  );

}


/* ============================================================
   SUMMARY MODE
============================================================ */

function setSummaryMode(
  submitted
){

  const active =
    document.getElementById(
      'summaryActiveActions'
    );


  const submittedActions =
    document.getElementById(
      'summarySubmittedActions'
    );


  if(
    active
  ){

    active.classList.toggle(
      'hidden',
      Boolean(
        submitted
      )
    );

  }


  if(
    submittedActions
  ){

    submittedActions.classList.toggle(
      'hidden',
      !submitted
    );

  }

}


/* ============================================================
   REPORT POINTS
============================================================ */

function getReportPoints(
  report,
  onlyChecked = true
){

  const state =
    report
      ?.report_data
      ?.state ||
    {};


  const reviewer =
    report?.reviewer ||
    report
      ?.report_data
      ?.meta
      ?.reviewer ||
    '';


  const points =
    [];


  SECTIONS.forEach(
    section => {

      if(
        !Array.isArray(
          section.items
        )
      ){

        return;

      }


      section.items.forEach(
        (
          text,
          index
        ) => {

          const key =
            `${section.id}__${index}`;


          const item =
            state[key];


          if(
            !item
          ){

            return;

          }


          if(
            onlyChecked &&
            !item.checked
          ){

            return;

          }


          points.push({

            key,

            section:
              section.title,

            text,

            checked:
              Boolean(
                item.checked
              ),

            comments:
              getReviewerComments(
                item,
                reviewer
              ),

            photos:
              getPhotos(
                item
              ),

            shipPhotos:
              getShipPhotos(item),

            followUpNeeded:
              Boolean(
                item.followUpNeeded
              ),

            shipComments:
              getShipComments(
                item
              )

          });

        }
      );

    }
  );


  return points;

}


/* ============================================================
   REVIEWER COMMENTS
============================================================ */

function getReviewerComments(
  item,
  fallbackReviewer = ''
){

  if(
    !item
  ){

    return [];

  }


  const candidates = [

    item.comments,

    item.reviewerComments,

    item.reviewer_comments,

    item.reviewComments

  ];


  for(
    const candidate of
    candidates
  ){

    const normalized =
      normalizeCommentValue(
        candidate,
        fallbackReviewer
      );


    if(
      normalized.length
    ){

      return normalized;

    }

  }


  const legacyFields = [

    'reviewerComment',

    'reviewer_comment',

    'reviewComment',

    'review_comment',

    'comment',

    'note'

  ];


  for(
    const field of
    legacyFields
  ){

    if(
      typeof item[field] ===
      'string' &&
      item[field].trim()
    ){

      return [

        {

          name:
            fallbackReviewer ||
            'Reviewer',

          text:
            item[field].trim(),

          timestamp:
            null

        }

      ];

    }

  }


  return [];

}


function normalizeCommentValue(
  value,
  fallbackName
){

  if(
    !value
  ){

    return [];

  }


  if(
    Array.isArray(
      value
    )
  ){

    return value
      .map(
        comment =>
          normalizeOneComment(
            comment,
            fallbackName
          )
      )
      .filter(
        Boolean
      );

  }


  const one =
    normalizeOneComment(
      value,
      fallbackName
    );


  return one
    ? [one]
    : [];

}


function normalizeOneComment(
  value,
  fallbackName
){

  if(
    typeof value ===
    'string'
  ){

    const text =
      value.trim();


    if(
      !text
    ){

      return null;

    }


    return {

      name:
        fallbackName ||
        'Reviewer',

      text,

      timestamp:
        null

    };

  }


  if(
    !value ||
    typeof value !==
      'object'
  ){

    return null;

  }


  const text =
    String(
      value.text ??
      value.comment ??
      value.message ??
      value.value ??
      ''
    ).trim();


  if(
    !text
  ){

    return null;

  }


  return {

    name:
      String(
        value.name ??
        value.reviewer ??
        value.author ??
        fallbackName ??
        'Reviewer'
      ).trim() ||
      'Reviewer',

    text,

    timestamp:
      value.timestamp ??
      value.createdAt ??
      null

  };

}


/* ============================================================
   PHOTOS
============================================================ */

function getPhotos(
  item
){

  if(
    !item
  ){

    return [];

  }


  if(
    !Array.isArray(
      item.photos
    )
  ){

    return [];

  }


  return item.photos
    .map(photo => {
      if(typeof photo === 'string') return photo;

      if(photo && typeof photo === 'object'){
        // Accept references saved by either the current or older naming format.
        const legacyPhotoId = photo.legacyPhotoId || photo.legacy_photo_id || photo.photoId || photo.photo_id || null;
        const storagePath = photo.storagePath || photo.storage_path || photo.path || null;

        if(legacyPhotoId || storagePath){
          return {
            ...photo,
            ...(legacyPhotoId ? { legacyPhotoId: String(legacyPhotoId) } : {}),
            ...(storagePath ? { storagePath: String(storagePath) } : {})
          };
        }

        const directSource = photo.url || photo.src || photo.data || photo.image || '';
        if(directSource) return directSource;
      }

      return '';
    })
    .filter(Boolean);

}


/* ============================================================
   SHIPBOARD PHOTOS
============================================================ */

function getShipPhotos(item){
  if(!item || !Array.isArray(item.shipPhotos)) return [];
  return item.shipPhotos.map(photo => {
    if(typeof photo === 'string') return photo;
    if(!photo || typeof photo !== 'object') return '';
    const legacyPhotoId = photo.legacyPhotoId || photo.legacy_photo_id || photo.photoId || photo.photo_id || null;
    const storagePath = photo.storagePath || photo.storage_path || photo.path || null;
    if(legacyPhotoId || storagePath){
      return {
        ...photo,
        ...(legacyPhotoId ? { legacyPhotoId: String(legacyPhotoId) } : {}),
        ...(storagePath ? { storagePath: String(storagePath) } : {})
      };
    }
    return photo.url || photo.src || photo.data || photo.image || '';
  }).filter(Boolean);
}


/* ============================================================
   SHIP COMMENTS
============================================================ */

function getShipComments(
  item
){

  if(
    !item
  ){

    return [];

  }


  const value =
    item.shipComments ??
    item.ship_comments ??
    item.shipComment ??
    [];


  if(
    Array.isArray(
      value
    )
  ){

    return value
      .map(
        comment =>
          normalizeShipComment(
            comment
          )
      )
      .filter(
        Boolean
      )
      .flatMap(
        comment =>
          splitShipCommentText(comment.text).map(
            part => ({ ...comment, ...parseShipCommentPart(part, comment.name) })
          )
      );

  }


  if(
    typeof value ===
    'string' &&
    value.trim()
  ){

    return [

      {

        name:
          'Ship',

        text:
          value.trim(),

        timestamp:
          null

      }

    ];

  }


  return [];

}


function normalizeShipComment(
  value
){

  if(
    typeof value ===
    'string'
  ){

    const text =
      value.trim();


    return text
      ? {

          name:
            'Ship',

          text,

          timestamp:
            null

        }
      : null;

  }


  if(
    !value ||
    typeof value !==
      'object'
  ){

    return null;

  }


  const text =
    String(
      value.text ??
      value.comment ??
      value.message ??
      ''
    ).trim();


  if(
    !text
  ){

    return null;

  }


  return {

    name:
      value.name ||
      value.ship ||
      'Ship',

    text,

    timestamp:
      value.timestamp ??
      value.createdAt ??
      null

  };

}


function getDepartmentGeneralCommentsFromReport(report, sectionId){
  const state = report?.report_data?.state || {};
  const value = state[`__department_general__${sectionId}`]?.comments;
  return Array.isArray(value) ? value : [];
}


/* ============================================================
   SUMMARY RENDERER
============================================================ */

function renderCurrentReportSummary(
  report,
  includeUnchecked = false
){

  const container =
    document.getElementById(
      'report-overall-content'
    );


  if(
    !container
  ){

    return;

  }


  // Keep the current report's saved ship focus requests available to the PDF/print module.
  window.__shipVisitShipFocusRequests = report?.report_data?.shipFocusRequests || {};
  window.__shipVisitCanManageShipFocus = !isShipboard() && String(report?.status || 'open') === 'open';
  window.__shipVisitActiveReportId = report?.id || null;

  const points =
    getReportPoints(
      report,
      !includeUnchecked
    );


  const departmentsWithComments = SECTIONS.filter(
    section => getDepartmentGeneralCommentsFromReport(report, section.id).length > 0
  );

  const hasShipFocusRequests = Object.values(report?.report_data?.shipFocusRequests || {})
    .some(value => String(typeof value === 'string' ? value : (value?.text || '')).trim());

  if(
    points.length === 0 &&
    departmentsWithComments.length === 0 &&
    !hasShipFocusRequests
  ){

    container.innerHTML = `
      <div class="empty">
        No checklist points were checked.
      </div>
    `;

    return;
  }


  const groups =
    groupPoints(
      points
    );

  // When a read-only user is allowed to see unchecked checklist items,
  // consistently keep checked findings first and leave unchecked items unchecked.
  groups.forEach(group => {
    group.points.sort((a, b) => Number(Boolean(b.checked)) - Number(Boolean(a.checked)));
  });

  const checkedPointCount = points.filter(point => point.checked).length;
  const uncheckedPointCount = points.length - checkedPointCount;


  const meta =
    report
      ?.report_data
      ?.meta ||
    {};


  container.innerHTML = `

    <div
      style="
        margin-bottom:18px;
      "
    >

      <div
        style="
          color:var(--vv-squid);
          font-size:16px;
          font-weight:800;
        "
      >

        REPORT OVERALL

      </div>


      <div
        style="
          margin-top:6px;
          color:var(--vv-gray);
          font-size:11px;
          line-height:1.7;
        "
      >

        <b>Ship:</b>

        ${escapeHtml(
          report.ship ||
          meta.ship ||
          ''
        )}

        <br>


        <b>Visit:</b>

        ${escapeHtml(
          report.date_on ||
          meta.dateOn ||
          ''
        )}

        ${
          report.date_off ||
          meta.dateOff
            ? ` → ${escapeHtml(
                report.date_off ||
                meta.dateOff ||
                ''
              )}`
            : ''
        }

        <br>


        <b>Reviewer:</b>

        ${escapeHtml(
          report.reviewer ||
          meta.reviewer ||
          ''
        )}

      </div>

      ${includeUnchecked ? `
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:11px;">
          <span style="display:inline-block;padding:6px 10px;border-radius:6px;background:#FCEBEC;color:#9D1010;font-size:11px;font-weight:800;">${checkedPointCount} CHECKED</span>
          <span style="display:inline-block;padding:6px 10px;border-radius:6px;background:#F0EDF3;color:#554760;font-size:11px;font-weight:800;">${uncheckedPointCount} NOT YET CHECKED</span>
        </div>
      ` : ''}

    </div>


    ${(() => {
      const requests = report?.report_data?.shipFocusRequests || {};
      const entries = Object.entries(requests).map(([sectionId, value]) => ({
        sectionId,
        section: (() => {
          const isGeneral = String(sectionId).endsWith('-general');
          const baseId = isGeneral ? String(sectionId).slice(0, -8) : sectionId;
          const title = SECTIONS.find(item => item.id === baseId)?.title || baseId;
          return isGeneral ? `${title} — General comments` : title;
        })(),
        text: focusDisplayText(value),
        name: typeof value === 'object' && value ? (value.name || value.email || 'Ship') : 'Ship'
      })).filter(item => String(item.text || '').trim());
      if(!entries.length) return '';
      return `<div style="margin:0 0 18px;padding:12px;border:1px solid var(--vv-line);border-radius:9px;background:#F0FAF5;">
        <div style="margin-bottom:8px;color:#087443;font-size:12px;font-weight:800;">SHIP FOCUS REQUESTS</div>
        ${entries.map(item => `<div style="margin-top:8px;padding:8px 10px;border-left:3px solid #079455;border-radius:5px;background:#fff;">
          <div style="font-size:10px;font-weight:800;color:var(--vv-squid);">${escapeHtml(item.section)}</div>
          <div style="margin-top:4px;font-size:11px;line-height:1.5;color:var(--vv-body);white-space:pre-wrap;">${escapeHtml(item.text)}</div>
          <div style="margin-top:4px;font-size:9px;color:var(--vv-gray);">From ship${item.name && item.name !== 'Ship' ? ` — ${escapeHtml(item.name)}` : ''}</div>
        </div>`).join('')}
      </div>`;
    })()}

    ${
      SECTIONS.map(section => {

        const group = groups.find(item => item.section === section.title);
        const generalComments = getDepartmentGeneralCommentsFromReport(report, section.id);
        const checkedPoints = group ? group.points.filter(point => point.checked) : [];
        const uncheckedPoints = includeUnchecked && group
          ? group.points.filter(point => !point.checked)
          : [];

        if((!group || group.points.length === 0) && !generalComments.length){
          return '';
        }

        return `
          <div style="margin-bottom:20px;">
            <div
              style="
                margin-bottom:9px;
                padding-bottom:6px;
                border-bottom:2px solid var(--vv-red);
                color:var(--vv-squid);
                font-size:14px;
                font-weight:800;
              "
            >
              ${escapeHtml(section.title)}
            </div>

            ${
              generalComments.length
                ? `
                  <div
                    style="
                      margin-bottom:10px;
                      padding:10px 12px;
                      border-left:4px solid var(--vv-squid);
                      border-radius:8px;
                      background:#F8F5FA;
                    "
                  >
                    <div style="color:var(--vv-squid);font-size:9px;font-weight:800;letter-spacing:.04em;">GENERAL COMMENTS</div>
                    ${generalComments.map(comment => `
                      <div style="margin-top:7px;font-size:11px;line-height:1.5;color:var(--vv-body);">
                        <strong>${escapeHtml(comment.name || 'Reviewer')}:</strong> ${escapeHtml(comment.text || '')}
                      </div>
                    `).join('')}
                  </div>
                `
                : ''
            }

            ${checkedPoints.map(renderSummaryPoint).join('')}

            ${uncheckedPoints.length ? `
              <div style="margin:14px 0 8px;padding-top:9px;border-top:1px dashed var(--vv-line);color:var(--vv-gray);font-size:11px;font-weight:800;letter-spacing:.02em;">
                NOT YET CHECKED (${uncheckedPoints.length})
              </div>
              ${uncheckedPoints.map(renderSummaryPoint).join('')}
            ` : ''}
          </div>
        `;

      }).join('')
    }

  `;

  // The read-only report summary is the screen used by Shipboard and Reviewers.
  // Bind photo buttons after the markup has been inserted into the page.
  hydratePhotoElements(container);

}


/* ============================================================
   SHIPBOARD: LOCAL STATE HELPERS (comments and photos appear immediately)
============================================================ */

// Copies ONLY the ship-owned fields returned by the server into the in-memory report,
// keeping every other field of the point (checked flag, reviewer comments, etc.) intact.
function applyShipboardItemToReport(report, pointKey, item){
  if(!report.report_data) report.report_data = {};
  if(!report.report_data.state) report.report_data.state = {};
  const existing = report.report_data.state[pointKey] || {};
  report.report_data.state[pointKey] = {
    ...existing,
    shipComments: Array.isArray(item?.shipComments) ? item.shipComments : (existing.shipComments || []),
    shipPhotos: Array.isArray(item?.shipPhotos) ? item.shipPhotos : (existing.shipPhotos || [])
  };
}


// Saves one new comment WITHOUT changing any SQL: the existing save function keeps only one
// comment per point, so the earlier comments are sent again together with the new one.
// Returns the point's updated ship fields.
async function saveShipboardCommentKeepingHistory(report, pointKey, newText, focusRequests){
  const existingItem = report?.report_data?.state?.[pointKey] || {};
  // Earlier comments are sent again WITH their own author, followed by the new one under the
  // signed-in login, so nobody's comment is relabeled with the email of the last person to save.
  const previous = getShipComments(existingItem)
    .filter(c => String(c.text || '').trim())
    .map(encodeShipCommentPart);
  const combinedText = [
    ...previous,
    encodeShipCommentPart({ name: currentAuthUserEmail || 'Ship', text: newText })
  ].join(SHIP_COMMENT_SEPARATOR);
  const result = await saveShipboardOpenUpdates({
    reportId: report.id,
    comments: { [pointKey]: combinedText },
    focusRequests: focusRequests || {},
    photos: {}
  });
  if(!result?.success) throw (result?.error || new Error('Could not save the comment.'));
  const returned = result.data?.state?.[pointKey];
  const item = (returned && Array.isArray(returned.shipComments) && returned.shipComments.length)
    ? returned
    : { ...existingItem, shipComments: [{ name: 'Ship', text: combinedText, timestamp: new Date().toISOString() }] };
  return { item, data: result.data };
}

function currentFocusValues(container){
  // The focus box is now only a draft for a NEW entry; stored requests are changed by Add / delete.
  return {};
}


// Reads the saved point back from the server (exactly what a reload would show) and copies
// its comments and photos into the on-screen report, so changes appear without restarting.
async function refreshShipboardPointFromServer(report, pointKey){
  try{
    const refreshed = await getReport(report.id);
    const serverItem = refreshed?.success ? refreshed.data?.report_data?.state?.[pointKey] : null;
    if(!serverItem) return false;
    if(!report.report_data) report.report_data = {};
    if(!report.report_data.state) report.report_data.state = {};
    const existing = report.report_data.state[pointKey] || {};
    report.report_data.state[pointKey] = {
      ...existing,
      photos: Array.isArray(serverItem.photos) ? serverItem.photos : (existing.photos || []),
      shipPhotos: Array.isArray(serverItem.shipPhotos) ? serverItem.shipPhotos : (existing.shipPhotos || []),
      shipComments: serverItem.shipComments !== undefined ? serverItem.shipComments : (existing.shipComments || [])
    };
    return true;
  }catch(error){
    console.warn('Could not refresh point from server:', error);
    return false;
  }
}

/* ---------- WHO ADDED A SHIPBOARD PHOTO ---------- */
function shipPhotoOwner(photo){
  const name = String(photo?.filename || '');
  const at = name.indexOf(SHIP_PHOTO_OWNER_MARK);
  return at > 0 ? name.slice(0, at).trim().toLowerCase() : '';
}
function isMyShipPhoto(photo){
  if(!photo || typeof photo !== 'object' || !currentAuthUserEmail) return false;
  const owner = shipPhotoOwner(photo);
  // Photos added before owners were recorded have no owner: shipboard users may remove them.
  return owner ? owner === String(currentAuthUserEmail).trim().toLowerCase() : true;
}

// Removes one photo record with the delete_report_photo_reference function, then tries the file.
async function removeShipboardPhoto(report, pointKey, storagePath){
  const { data: stored, error: readError } = await supabase
    .from('ship_visit_reports')
    .select('report_data')
    .eq('id', report.id)
    .eq('status', 'open')
    .maybeSingle();
  if(readError) throw readError;
  const point = stored?.report_data?.state?.[pointKey];
  if(!point || !Array.isArray(point.shipPhotos)) throw new Error('The photo was not found on this report.');
  const photoIndex = point.shipPhotos.findIndex(photo => photoPathOf(photo) === storagePath);
  if(photoIndex < 0) throw new Error('The photo was not found on this report.');

  const { data: result, error: rpcError } = await supabase.rpc('delete_report_photo_reference', {
    p_report_id: report.id,
    p_point_key: pointKey,
    p_photo_type: 'shipPhotos',
    p_photo_index: photoIndex
  });
  if(rpcError) throw rpcError;
  if(result && result.success === false) throw new Error('The photo could not be removed from the report.');
  try{ await deleteStoragePhoto(storagePath); }catch(error){ console.warn('Photo file could not be removed from storage:', error); }
}

function photoPathOf(photo){
  if(!photo) return '';
  if(typeof photo === 'string') return photo;
  return String(photo.storagePath || photo.storage_path || photo.path || photo.url || '');
}

// Redraws the current department but keeps anything typed in other boxes.
// skipDraftKey = the comment box that was just saved (so it comes back empty).
function rerenderShipboardDepartment(report, departmentId, skipDraftKey){
  const container = document.getElementById('report-overall-content');
  if(!container) return;
  const drafts = [];
  container.querySelectorAll('[data-ship-comment-key]').forEach(el => {
    drafts.push({ attr: 'data-ship-comment-key', key: el.getAttribute('data-ship-comment-key'), value: el.value });
  });
  container.querySelectorAll('[data-ship-focus-section]').forEach(el => {
    drafts.push({ attr: 'data-ship-focus-section', key: el.getAttribute('data-ship-focus-section'), value: el.value });
  });
  const scrollY = window.scrollY;
  renderShipboardOpenReportDepartment(report, departmentId);
  const fresh = document.getElementById('report-overall-content');
  drafts.forEach(draft => {
    if(draft.attr === 'data-ship-comment-key' && draft.key === skipDraftKey) return;
    const target = [...fresh.querySelectorAll(`[${draft.attr}]`)].find(el => el.getAttribute(draft.attr) === draft.key);
    if(target && draft.value) target.value = draft.value;
  });
  window.scrollTo(0, scrollY);
}


/* ============================================================
   SHIPBOARD READ-ONLY OPEN REPORT — DEPARTMENT HOME
   Mirrors the Shoreside department-card layout without exposing
   checklist edit controls to Shipboard users.
============================================================ */

function renderShipboardOpenReportDepartments(report){
  const container = document.getElementById('report-overall-content');
  if(!container) return;

  const points = getReportPoints(report, false);
  const checkedPoints = points.filter(point => Boolean(point.checked));
  const uncheckedPoints = points.filter(point => !point.checked);
  const followUpCount = points.filter(point => Boolean(point.followUpNeeded)).length;
  const meta = report?.report_data?.meta || {};

  // Read-only copies of what shoreside entered: Leaders Onboard and General Report Comments.
  const shoreState = report?.report_data?.state || {};
  const leaderRoles = [
    ['fb_director', 'F&B Director'],
    ['sr_exec_chef', 'Sr. Exec Chef'],
    ['restaurant_ops_manager', 'Restaurant Operations Manager'],
    ['beverage_ops_manager', 'Beverage Operations Manager'],
    ['sanitation_officer', 'Sanitation Officer'],
    ['procurement_manager', 'Procurement Manager'],
    ['hotel_controller', 'Hotel Controller'],
    ['public_health_director', 'Public Health Director']
  ];
  const leaderNames = shoreState.__leaders_onboard__?.names || {};
  const leaderRows = leaderRoles.filter(([id]) => String(leaderNames[id] || '').trim());
  const leadersHtml = leaderRows.length ? `
    <div style="margin-bottom:16px;padding:14px;background:#FFFFFF;border:1px solid var(--vv-line);border-radius:10px;">
      <div style="color:var(--vv-squid);font-size:15px;font-weight:800;margin-bottom:10px;">LEADERS ONBOARD</div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;">
        ${leaderRows.map(([id, label]) => `
          <div>
            <div style="font-size:10px;font-weight:800;color:var(--vv-gray);">${escapeHtml(label)}</div>
            <div style="font-size:14px;color:var(--vv-squid);margin-top:2px;">${escapeHtml(String(leaderNames[id]).trim())}</div>
          </div>
        `).join('')}
      </div>
    </div>` : '';
  const generalComments = Array.isArray(shoreState.__report_general__?.comments) ? shoreState.__report_general__.comments : [];
  const generalHtml = generalComments.length ? `
    <div style="margin-bottom:16px;padding:14px;background:#FFFFFF;border:1px solid var(--vv-line);border-radius:10px;">
      <div style="color:var(--vv-squid);font-size:15px;font-weight:800;margin-bottom:10px;">GENERAL REPORT COMMENTS</div>
      ${generalComments.map(comment => `
        <div style="margin-bottom:8px;padding:10px 12px;background:#F7F5F9;border-left:3px solid var(--vv-squid);border-radius:6px;">
          <div style="font-size:12px;font-weight:800;color:#1B1B1B;">${escapeHtml(comment?.name || 'Reviewer')}:</div>
          <div style="font-size:13px;color:#1B1B1B;white-space:pre-wrap;margin-top:2px;">${escapeHtml(comment?.text || '')}</div>
        </div>
      `).join('')}
    </div>` : '';

  container.innerHTML = `
    <div style="margin-bottom:20px;">
      <div style="color:var(--vv-squid);font-size:16px;font-weight:800;">REPORT OVERALL</div>
      <div style="margin-top:6px;color:var(--vv-gray);font-size:11px;line-height:1.7;">
        <b>Ship:</b> ${escapeHtml(report.ship || meta.ship || '')}<br>
        <b>Visit:</b> ${escapeHtml(report.date_on || meta.dateOn || '')}
        ${(report.date_off || meta.dateOff) ? ` → ${escapeHtml(report.date_off || meta.dateOff || '')}` : ''}<br>
        <b>Reviewer:</b> ${escapeHtml(report.reviewer || meta.reviewer || '')}
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;">
        <span style="display:inline-block;padding:7px 11px;border-radius:7px;background:#FCEBEC;color:#9D1010;font-size:11px;font-weight:800;">${checkedPoints.length} CHECKED</span>
        <span style="display:inline-block;padding:7px 11px;border-radius:7px;background:#F0EDF3;color:#554760;font-size:11px;font-weight:800;">${uncheckedPoints.length} NOT YET CHECKED</span>
        <span style="display:inline-block;padding:7px 11px;border-radius:7px;background:#EAF2FC;color:#234A78;font-size:11px;font-weight:800;">${followUpCount} SHIP FOLLOW-UPS</span>
      </div>
    </div>

    ${leadersHtml}${generalHtml}
    <div style="margin-bottom:10px;color:var(--vv-squid);font-size:15px;font-weight:800;">DEPARTMENTS</div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px;">
      ${SECTIONS.map(section => {
        const departmentPoints = points.filter(point => point.section === section.title);
        const departmentChecked = departmentPoints.filter(point => Boolean(point.checked)).length;
        const departmentFollowUps = departmentPoints.filter(point => Boolean(point.followUpNeeded)).length;
        return `
          <button type="button" data-shipboard-department="${escapeHtml(section.id)}"
            style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;min-height:150px;padding:20px 16px;border:1px solid var(--vv-line);border-radius:14px;background:#FFFFFF;color:var(--vv-squid);text-align:center;cursor:pointer;font-family:inherit;">
            <span style="font-size:14px;font-weight:800;line-height:1.45;">${escapeHtml(section.title)}</span>
            <span style="font-size:26px;font-weight:800;line-height:1;">${departmentChecked}/${departmentPoints.length}</span>
            <span style="font-size:9px;font-weight:800;color:var(--vv-gray);">POINTS CHECKED</span>
            <span style="font-size:10px;color:var(--vv-gray);">${departmentFollowUps} ship follow-up${departmentFollowUps === 1 ? '' : 's'}</span>
            <span style="font-size:10px;font-weight:800;">OPEN DEPARTMENT →</span>
          </button>
        `;
      }).join('')}
    </div>
    <div style="margin-top:12px;color:var(--vv-gray);font-size:11px;line-height:1.5;">Select a department to review checked findings, unchecked points, reviewer comments, photos, and ship follow-ups. Reviewer findings are read-only. Shipboard comments and focus requests can be saved.</div>
  `;

  container.querySelectorAll('[data-shipboard-department]').forEach(button => {
    button.addEventListener('click', () => {
      renderShipboardOpenReportDepartment(report, button.dataset.shipboardDepartment);
    });
  });
}


/* ============================================================
   SHIPBOARD READ-ONLY OPEN REPORT — DEPARTMENT DETAIL
============================================================ */

function renderShipboardShipCommentField(point){
  // Existing saved comments are displayed once in the report summary
  // under SHIP COMMENTS / RESPONSES. This panel is only for adding a NEW
  // ship-side comment, so do not render the saved comment or prefill the
  // textarea here (that caused the same comment to appear twice).
  if(!point.followUpNeeded) return '';
  const key = escapeHtml(point.key);
  return `
    <section data-ship-comment-panel="${key}"
      style="margin:-4px 0 12px 30px;padding:12px;border:1px solid #D9D3E0;border-radius:9px;background:#fff;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;">
        <strong style="font-size:11px;color:var(--vv-squid);">SHIP TEAM COMMENT</strong>
        <div style="display:flex;gap:7px;">
          <button type="button" data-ship-comment-focus="${key}"
            style="padding:8px 11px;border:1px solid #D9D3E0;border-radius:7px;background:#fff;color:var(--vv-squid);font:inherit;font-size:11px;font-weight:800;cursor:pointer;">Comment</button>
          <button type="button" data-ship-photo-notice="${key}"
            style="padding:8px 11px;border:1px solid #D9D3E0;border-radius:7px;background:#fff;color:var(--vv-squid);font:inherit;font-size:11px;font-weight:800;cursor:pointer;">Photo</button>
        </div>
      </div>
      <textarea data-ship-comment-key="${key}" rows="3" maxlength="3000"
        placeholder="Add a new ship-side response for this follow-up..."
        style="display:block;width:100%;box-sizing:border-box;padding:10px;border:1px solid var(--vv-line);border-radius:7px;font:inherit;font-size:12px;resize:vertical;"></textarea>
      <button type="button" data-add-ship-comment-key="${key}"
        style="display:block;width:100%;min-height:40px;margin-top:8px;padding:9px;border:0;border-radius:7px;background:var(--vv-squid);color:#fff;font:inherit;font-size:12px;font-weight:800;cursor:pointer;">Add</button>
      <div data-ship-comment-local-status="${key}" role="status" aria-live="polite"
        style="margin-top:6px;font-size:11px;color:var(--vv-gray);"></div>
    </section>`;
}

/* One entry list + input + Add button, stored under shipFocusRequests[key].
   Used for the Ship Focus Request and for the department General Comments. */
function renderFocusBox(report, key, title, placeholder){
  const entries = focusEntriesFrom(report?.report_data?.shipFocusRequests?.[key]);
  const me = String(currentAuthUserEmail || '').toLowerCase();
  return `
    <div style="margin-bottom:8px;color:var(--vv-squid);font-size:11px;font-weight:800;">${escapeHtml(title)}</div>
    ${entries.map((entry, entryIndex) => {
      const mine = isShipboard() && String(entry.name || '').trim().toLowerCase() === me;
      return `<div style="position:relative;margin-bottom:8px;padding:8px ${mine ? '38px' : '10px'} 8px 10px;border-left:3px solid #079455;border-radius:6px;background:#EAF8F0;">
        <div style="font-size:11px;font-weight:800;color:#087443;">${escapeHtml(entry.name)}:</div>
        <div style="margin-top:3px;font-size:12px;line-height:1.5;white-space:pre-wrap;">${escapeHtml(entry.text)}</div>
        ${mine ? `<button type="button" data-delete-ship-focus="${escapeHtml(key)}" data-ship-focus-index="${entryIndex}"
          aria-label="Delete your comment" title="Delete your comment"
          style="position:absolute;top:7px;right:7px;width:24px;height:24px;border:1px solid #E4D8E8;border-radius:50%;background:#fff;color:#C41425;font-size:18px;line-height:1;font-weight:800;cursor:pointer;">×</button>` : ''}
      </div>`;
    }).join('')}
    <textarea id="ship-focus-${escapeHtml(key)}" data-ship-focus-section="${escapeHtml(key)}" rows="2" maxlength="3000"
      placeholder="${escapeHtml(placeholder)}"
      style="width:100%;box-sizing:border-box;padding:9px;border:1px solid var(--vv-line);border-radius:6px;font:inherit;font-size:12px;resize:vertical;"></textarea>
    <button type="button" data-add-ship-focus="${escapeHtml(key)}"
      style="margin-top:8px;width:100%;min-height:42px;border:0;border-radius:8px;background:#3C1053;color:#fff;font:inherit;font-size:13px;font-weight:800;cursor:pointer;">Add</button>
    <div style="margin-top:6px;color:var(--vv-gray);font-size:10px;">Each entry is saved separately. Reviewer findings remain unchanged.</div>
  `;
}

function renderShipboardOpenReportDepartment(report, departmentId){
  const container = document.getElementById('report-overall-content');
  if(!container) return;

  const section = SECTIONS.find(item => item.id === departmentId);
  if(!section){
    renderShipboardOpenReportDepartments(report);
    return;
  }

  const points = getReportPoints(report, false).filter(point => point.section === section.title);
  const checkedPoints = points.filter(point => Boolean(point.checked));
  const uncheckedPoints = points.filter(point => !point.checked);
  const generalComments = getDepartmentGeneralCommentsFromReport(report, section.id);
  const meta = report?.report_data?.meta || {};

  container.innerHTML = `
    <div style="margin-bottom:16px;">
      <button type="button" data-shipboard-back-departments
        style="min-height:38px;margin-bottom:15px;padding:8px 13px;border:1px solid var(--vv-squid);border-radius:8px;background:#FFFFFF;color:var(--vv-squid);font-family:inherit;font-size:12px;font-weight:700;cursor:pointer;">
        ← Back to Departments
      </button>
      <div style="color:var(--vv-squid);font-size:16px;font-weight:800;">${escapeHtml(section.title)}</div>
      <div style="margin-top:6px;color:var(--vv-gray);font-size:11px;line-height:1.7;">
        <b>Ship:</b> ${escapeHtml(report.ship || meta.ship || '')}<br>
        <b>Visit:</b> ${escapeHtml(report.date_on || meta.dateOn || '')}
        ${(report.date_off || meta.dateOff) ? ` → ${escapeHtml(report.date_off || meta.dateOff || '')}` : ''}<br>
        <b>Reviewer:</b> ${escapeHtml(report.reviewer || meta.reviewer || '')}
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;">
        <span style="display:inline-block;padding:6px 10px;border-radius:6px;background:#FCEBEC;color:#9D1010;font-size:11px;font-weight:800;">${checkedPoints.length} CHECKED</span>
        <span style="display:inline-block;padding:6px 10px;border-radius:6px;background:#F0EDF3;color:#554760;font-size:11px;font-weight:800;">${uncheckedPoints.length} NOT YET CHECKED</span>
      </div>
      <div style="margin-top:12px;padding:12px;border:1px solid var(--vv-line);border-radius:9px;background:#FBFAFC;">
        ${renderFocusBox(report, section.id, 'SHIP FOCUS REQUEST — ' + section.title, 'Add a request or focus area for this department...')}
      </div>
    </div>

    ${generalComments.length ? `
      <div style="margin-bottom:12px;padding:10px 12px;border-left:4px solid var(--vv-squid);border-radius:8px;background:#F8F5FA;">
        <div style="color:var(--vv-squid);font-size:10px;font-weight:800;letter-spacing:.04em;">DEPARTMENT GENERAL COMMENTS</div>
        ${generalComments.map(comment => `<div style="margin-top:7px;font-size:11px;line-height:1.5;color:var(--vv-body);"><strong>${escapeHtml(comment.name || 'Reviewer')}:</strong> ${escapeHtml(comment.text || '')}</div>`).join('')}
      </div>
    ` : ''}

    <div style="margin:12px 0 8px;padding-bottom:6px;border-bottom:2px solid var(--vv-red);color:var(--vv-squid);font-size:13px;font-weight:800;">CHECKED POINTS${checkedPoints.length ? ` (${checkedPoints.length})` : ''}</div>
    ${checkedPoints.length ? checkedPoints.map(point => renderSummaryPoint(point) + renderShipboardShipCommentField(point)).join('') : '<div class="empty" style="margin-bottom:12px;">No points have been checked in this department.</div>'}

    <div style="margin:16px 0 8px;padding:9px 0 6px;border-bottom:1px dashed var(--vv-line);color:var(--vv-gray);font-size:12px;font-weight:800;">NOT YET CHECKED (${uncheckedPoints.length})</div>
    ${uncheckedPoints.length ? uncheckedPoints.map(point => renderSummaryPoint(point) + renderShipboardShipCommentField(point)).join('') : '<div class="empty">All points in this department have been checked.</div>'}

    <div style="position:sticky;bottom:8px;z-index:5;margin:18px 0 6px;padding:12px;border:1px solid var(--vv-line);border-radius:10px;background:#FFFFFF;box-shadow:0 4px 18px rgba(30,15,40,.12);">
      <button type="button" data-save-shipboard-updates style="width:100%;min-height:44px;padding:11px 16px;border:0;border-radius:8px;background:var(--vv-squid);color:#fff;font:inherit;font-size:12px;font-weight:800;cursor:pointer;">SAVE SHIP COMMENTS AND FOCUS REQUEST</button>
      <div data-shipboard-save-status role="status" aria-live="polite" style="margin-top:7px;text-align:center;font-size:11px;color:var(--vv-gray);"></div>
    </div>
  `;

  const backButton = container.querySelector('[data-shipboard-back-departments]');
  if(backButton){
    backButton.addEventListener('click', () => renderShipboardOpenReportDepartments(report));
  }

  const findByAttr = (attr, key) =>
    [...container.querySelectorAll(`[${attr}]`)].find(el => el.getAttribute(attr) === key) || null;
  const localStatusFor = key => findByAttr('data-ship-comment-local-status', key);

  /* ---------- ADD ONE NEW COMMENT (appends; never replaces earlier comments) ---------- */
  container.querySelectorAll('[data-add-ship-comment-key]').forEach(button => {
    button.addEventListener('click', async () => {
      const key = button.dataset.addShipCommentKey;
      const input = findByAttr('data-ship-comment-key', key);
      const local = localStatusFor(key);
      if(!input) return;
      const text = input.value.trim();
      if(!text){
        if(local) local.textContent = 'Enter a comment before saving.';
        input.focus();
        return;
      }
      button.disabled = true;
      button.textContent = 'Adding...';
      if(local) local.textContent = 'Saving...';
      try{
        const saved = await saveShipboardCommentKeepingHistory(report, key, text, currentFocusValues(container));
        applyShipboardItemToReport(report, key, saved.item);
        await refreshShipboardPointFromServer(report, key);
        // Redraw straight away: new comment appears in green, input is cleared.
        rerenderShipboardDepartment(report, departmentId, key);
        const freshLocal = document.querySelector(`#report-overall-content [data-ship-comment-local-status="${CSS.escape(key)}"]`);
        if(freshLocal) freshLocal.textContent = 'Comment added.';
      }catch(error){
        console.error('Adding ship comment failed:', error);
        button.disabled = false;
        button.textContent = 'Add';
        if(local) local.textContent = `Could not save comment: ${error?.message || 'Please try again.'}`;
      }
    });
  });


  /* ---------- DELETE ONE OF MY SHIPBOARD COMMENTS (the red X) ---------- */
  container.querySelectorAll('[data-delete-green-ship-comment-key]').forEach(button => {
    button.addEventListener('click', async () => {
      const key = button.dataset.deleteGreenShipCommentKey;
      const index = Number(button.dataset.shipCommentIndex);
      const item = report?.report_data?.state?.[key] || {};
      const entries = getShipComments(item);
      if(!Number.isInteger(index) || index < 0 || index >= entries.length) return;
      if(!window.confirm('Delete this ship comment?')) return;
      button.disabled = true;
      button.style.opacity = '0.5';
      try{
        const remaining = entries
          .filter((_, i) => i !== index)
          .filter(entry => String(entry.text || '').trim())
          .map(encodeShipCommentPart);
        // Dedicated RPC: replaces the point's comment text, and an empty string clears it
        // (the generic save RPC ignores empty text, so the comment used to come back).
        const result = await setShipboardOpenComment({
          reportId: report.id,
          pointKey: key,
          text: remaining.join(SHIP_COMMENT_SEPARATOR)
        });
        if(!result?.success) throw (result?.error || new Error('Could not delete the comment.'));
        // show the result straight away, then confirm with what the server really stored
        applyShipboardItemToReport(report, key, {
          shipComments: remaining.length
            ? [{ name: entries[0]?.name || 'Ship', text: remaining.join(SHIP_COMMENT_SEPARATOR), timestamp: new Date().toISOString() }]
            : [],
          shipPhotos: item.shipPhotos || []
        });
        await refreshShipboardPointFromServer(report, key);
        rerenderShipboardDepartment(report, departmentId, null);
      }catch(error){
        console.error('Deleting ship comment failed:', error);
        button.disabled = false;
        button.style.opacity = '';
        alert(`Could not delete the comment: ${error?.message || 'Please try again.'}`);
      }
    });
  });

  /* ---------- DELETE ONE OF MY SHIPBOARD PHOTOS (the red X) ---------- */
  container.querySelectorAll('[data-delete-ship-photo-key]').forEach(button => {
    button.addEventListener('click', async event => {
      event.stopPropagation();
      const key = button.dataset.deleteShipPhotoKey;
      const path = button.dataset.shipPhotoPath;
      const item = report?.report_data?.state?.[key] || {};
      const photos = Array.isArray(item.shipPhotos) ? item.shipPhotos : [];
      const photo = photos.find(entry => photoPathOf(entry) === path);
      if(!photo || !isMyShipPhoto(photo)){
        alert('You can only delete photos that you added with your own login.');
        return;
      }
      if(!window.confirm('Delete this photo?')) return;
      button.disabled = true;
      button.style.opacity = '0.5';
      try{
        await removeShipboardPhoto(report, key, path);
        applyShipboardItemToReport(report, key, {
          shipComments: item.shipComments || [],
          shipPhotos: photos.filter(entry => photoPathOf(entry) !== path)
        });
        await refreshShipboardPointFromServer(report, key);
        rerenderShipboardDepartment(report, departmentId, null);
      }catch(error){
        console.error('Deleting ship photo failed:', error);
        button.disabled = false;
        button.style.opacity = '';
        alert(`Could not delete the photo: ${error?.message || 'Please try again.'}`);
      }
    });
  });

  /* ---------- SHIP FOCUS REQUEST: add / delete entries ---------- */
  const saveFocusEntries = async (sectionId, entries) => {
    const encoded = entries.map(entry => `${entry.name}${SHIP_FOCUS_AUTHOR_MARK}${entry.text}`).join(SHIP_COMMENT_SEPARATOR);
    if(encoded.length > 3000){
      throw new Error('The focus request is too long (3000 characters in total). Delete an older entry first.');
    }
    const result = await saveShipboardOpenUpdates({
      reportId: report.id,
      comments: {},
      focusRequests: { [sectionId]: entries.length ? encoded : '' },
      photos: {}
    });
    if(!result?.success) throw (result?.error || new Error('Could not save the focus request.'));
    const stored = { ...(report.report_data?.shipFocusRequests || {}) };
    if(result.data?.shipFocusRequests){
      report.report_data = { ...(report.report_data || {}), shipFocusRequests: result.data.shipFocusRequests };
    }else{
      if(entries.length) stored[sectionId] = { text: encoded, name: currentAuthUserEmail, email: currentAuthUserEmail };
      else delete stored[sectionId];
      report.report_data = { ...(report.report_data || {}), shipFocusRequests: stored };
    }
  };

  container.querySelectorAll('[data-add-ship-focus]').forEach(button => {
    button.addEventListener('click', async () => {
      const sectionId = button.dataset.addShipFocus;
      const input = container.querySelector(`[data-ship-focus-section="${CSS.escape(sectionId)}"]`);
      const text = String(input?.value || '').trim();
      if(!text) return;
      button.disabled = true;
      try{
        const entries = [
          ...focusEntriesFrom(report?.report_data?.shipFocusRequests?.[sectionId]),
          { name: currentAuthUserEmail, text }
        ];
        await saveFocusEntries(sectionId, entries);
        if(input) input.value = '';
        rerenderShipboardDepartment(report, departmentId, null);
      }catch(error){
        console.error('Adding ship focus request failed:', error);
        button.disabled = false;
        alert(`Could not save the focus request: ${error?.message || 'Please try again.'}`);
      }
    });
  });

  container.querySelectorAll('[data-delete-ship-focus]').forEach(button => {
    button.addEventListener('click', async () => {
      const sectionId = button.dataset.deleteShipFocus;
      const index = Number(button.dataset.shipFocusIndex);
      const entries = focusEntriesFrom(report?.report_data?.shipFocusRequests?.[sectionId]);
      if(!Number.isInteger(index) || index < 0 || index >= entries.length) return;
      if(String(entries[index].name || '').trim().toLowerCase() !== String(currentAuthUserEmail || '').toLowerCase()){
        alert('You can only delete focus requests that you added with your own login.');
        return;
      }
      if(!window.confirm('Delete this focus request?')) return;
      button.disabled = true;
      try{
        await saveFocusEntries(sectionId, entries.filter((_, i) => i !== index));
        rerenderShipboardDepartment(report, departmentId, null);
      }catch(error){
        console.error('Deleting ship focus request failed:', error);
        button.disabled = false;
        alert(`Could not delete the focus request: ${error?.message || 'Please try again.'}`);
      }
    });
  });

  /* ---------- BOTTOM SAVE BUTTON: sends any unsent comments + the focus request ---------- */
  const saveButtons = [...container.querySelectorAll('[data-save-shipboard-updates]')];
  const handleShipboardSave = async () => {
    const status = container.querySelector('[data-shipboard-save-status]');
    saveButtons.forEach(button => { button.disabled = true; button.textContent = 'SAVING...'; });
    if(status) status.textContent = 'Saving...';
    let appended = 0;
    try{
      for(const input of [...container.querySelectorAll('[data-ship-comment-key]')]){
        const text = input.value.trim();
        if(!text) continue;
        const key = input.dataset.shipCommentKey;
        const saved = await saveShipboardCommentKeepingHistory(report, key, text, currentFocusValues(container));
        applyShipboardItemToReport(report, key, saved.item);
        input.value = '';
        appended++;
      }

      for(const input of [...container.querySelectorAll('[data-ship-focus-section]')]){
        const text = input.value.trim();
        if(!text) continue;
        const sectionId = input.dataset.shipFocusSection;
        const entries = [
          ...focusEntriesFrom(report?.report_data?.shipFocusRequests?.[sectionId]),
          { name: currentAuthUserEmail, text }
        ];
        await saveFocusEntries(sectionId, entries);
        input.value = '';
        appended++;
      }
      if(appended) rerenderShipboardDepartment(report, departmentId, null);
      const freshStatus = document.querySelector('#report-overall-content [data-shipboard-save-status]');
      if(freshStatus) freshStatus.textContent = 'Saved successfully';
      else if(status) status.textContent = 'Saved successfully';
    }catch(error){
      console.error('Saving shipboard open updates failed:', error);
      if(status) status.textContent = `Save failed: ${error?.message || 'Please try again.'}`;
    }finally{
      saveButtons.forEach(button => { button.disabled = false; button.textContent = 'SAVE SHIP COMMENTS AND FOCUS REQUEST'; });
    }
  };
  saveButtons.forEach(button => button.addEventListener('click', handleShipboardSave));

  container.querySelectorAll('[data-ship-comment-focus]').forEach(button => {
    button.addEventListener('click', () => {
      findByAttr('data-ship-comment-key', button.dataset.shipCommentFocus)?.focus();
    });
  });

  /* ---------- PHOTO: same private bucket and same path logic as shoreside ---------- */
  container.querySelectorAll('[data-ship-photo-notice]').forEach(button => {
    button.addEventListener('click', () => {
      const key = button.dataset.shipPhotoNotice;
      const local = localStatusFor(key);
      const picker = document.createElement('input');
      picker.type = 'file';
      picker.accept = 'image/jpeg,image/png,image/webp,image/gif';
      picker.multiple = true;
      picker.style.display = 'none';
      document.body.appendChild(picker);

      picker.addEventListener('change', async () => {
        const files = Array.from(picker.files || []);
        picker.remove();
        if(!files.length) return;
        try{
          button.disabled = true;
          for(let index = 0; index < files.length; index++){
            const file = files[index];
            if(local) local.textContent = `Uploading photo ${index + 1} of ${files.length}...`;
            if(!/^image\/(jpeg|png|webp|gif)$/i.test(file.type)){
              throw new Error(`${file.name}: choose a JPG, PNG, WEBP, or GIF image.`);
            }
            if(file.size > 12 * 1024 * 1024){
              throw new Error(`${file.name}: each photo must be 12 MB or smaller.`);
            }
            const dataUrl = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result || ''));
              reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
              reader.readAsDataURL(file);
            });

            const uploaded = await uploadPhotoDataUrl(report.id, key, dataUrl, file.name);
            const photoRecord = {
              storagePath: uploaded.storagePath,
              path: uploaded.storagePath,
              filename: `${currentAuthUserEmail}${SHIP_PHOTO_OWNER_MARK}${file.name}`.slice(0, 200),
              contentType: uploaded.contentType || file.type,
              uploadedAt: uploaded.uploadedAt || new Date().toISOString()
            };

            // Append (never replace) this photo to the point's shipboard photo list.
            const saved = await saveShipboardOpenUpdates({
              reportId: report.id,
              comments: {},
              focusRequests: currentFocusValues(container),
              photos: { [key]: [photoRecord] }
            });
            if(!saved?.success) throw (saved?.error || new Error(`Uploaded ${file.name}, but could not attach it to the report.`));
            // 1) show it immediately from what the save returned (or from what we just uploaded)
            const existingItem = report?.report_data?.state?.[key] || {};
            const returned = saved.data?.state?.[key];
            let photoList = Array.isArray(returned?.shipPhotos) ? returned.shipPhotos : null;
            if(!photoList){
              photoList = [...(Array.isArray(existingItem.shipPhotos) ? existingItem.shipPhotos : []), photoRecord];
            }
            applyShipboardItemToReport(report, key, { shipComments: existingItem.shipComments || [], shipPhotos: photoList });
            // 2) then read back exactly what the server stored, same as a reload would
            await refreshShipboardPointFromServer(report, key);
            // 3) safety net: the new file must be visible even if the server copy lags behind
            const afterItem = report?.report_data?.state?.[key] || {};
            const known = [...(afterItem.shipPhotos || []), ...(afterItem.photos || [])].map(photoPathOf);
            if(!known.includes(photoRecord.storagePath)){
              applyShipboardItemToReport(report, key, {
                shipComments: afterItem.shipComments || [],
                shipPhotos: [...(afterItem.shipPhotos || []), photoRecord]
              });
            }
          }
          rerenderShipboardDepartment(report, departmentId, null);
          const freshLocal = document.querySelector(`#report-overall-content [data-ship-comment-local-status="${CSS.escape(key)}"]`);
          if(freshLocal) freshLocal.textContent = files.length === 1 ? 'Photo added.' : `${files.length} photos added.`;
        }catch(error){
          console.error('Shipboard photo upload/save failed:', error);
          if(local) local.textContent = `Photo upload failed: ${error?.message || 'Please try again.'}`;
          button.disabled = false;
        }
      }, { once: true });

      picker.click();
    });
  });

  hydratePhotoElements(container);
}


function groupPoints(
  points
){

  const groups =
    [];


  points.forEach(
    point => {

      let group =
        groups.find(
          entry =>
            entry.section ===
            point.section
        );


      if(
        !group
      ){

        group = {

          section:
            point.section,

          points:[]

        };


        groups.push(
          group
        );

      }


      group.points.push(
        point
      );

    }
  );


  return groups;

}


function renderSummaryPoint(
  point
){

  const completed =
    point.followUpNeeded &&
    point.shipComments.length >
      0;

  const pointChecked = Boolean(point.checked);
  const markerBackground = pointChecked ? 'var(--vv-red)' : '#F0EDF3';
  const markerColor = pointChecked ? '#FFFFFF' : '#655A70';


  return `

    <div
      style="
        margin-bottom:11px;
        padding:12px;
        border:1px solid var(--vv-line);
        border-left:4px solid ${point.checked ? 'var(--vv-squid)' : '#9B91A2'};
        border-radius:8px;
        background:${point.checked ? '#FFFFFF' : '#F7F6F8'};
      "
    >

      <div
        style="
          display:flex;
          align-items:flex-start;
          gap:8px;
        "
      >

        <div
          style="
            width:22px;
            height:22px;
            flex:0 0 22px;
            display:flex;
            align-items:center;
            justify-content:center;
            border-radius:50%;
            box-sizing:border-box;
            border:${point.checked ? '0' : '2px solid #9B91A2'};
            background:${point.checked ? 'var(--vv-red)' : '#FFFFFF'};
            color:${point.checked ? '#FFFFFF' : '#9B91A2'};
            font-size:11px;
            font-weight:800;
          "
        >

          ${point.checked ? '✓' : ''}

        </div>


        <div
          style="
            flex:1;
            font-size:13px;
            line-height:1.5;
            font-weight:700;
          "
        >

          ${escapeHtml(point.text)}
          ${!point.checked ? '<span style="display:inline-block;margin-left:7px;padding:2px 6px;border-radius:4px;background:#ECE8F0;color:#6E6278;font-size:9px;font-weight:800;vertical-align:middle;">NOT CHECKED</span>' : ''}

        </div>

      </div>


      ${
        point.followUpNeeded
          ? `

            <div
              style="
                margin-top:9px;
              "
            >

              <span
                class="status ${
                  completed
                    ? 'green'
                    : 'blue'
                }"
              >

                ${
                  completed
                    ? 'SHIP FOLLOW-UP COMPLETED'
                    : 'FOLLOW-UP NEEDED FROM SHIP'
                }

              </span>

            </div>

          `
          : ''
      }


      ${
        point.comments.length
          ? `

            <div
              style="
                margin-top:10px;
              "
            >

              <div
                class="response-label"
              >

                SHORESIDE COMMENTS

              </div>


              ${
                point.comments
                  .map(
                    comment => `

                      <div
                        class="comment"
                      >

                        <strong>

                          ${escapeHtml(
                            comment.name ||
                            'Reviewer'
                          )}:

                        </strong>


                        <div
                          style="
                            margin-top:3px;
                          "
                        >

                          ${escapeHtml(
                            comment.text
                          )}

                        </div>

                      </div>

                    `
                  )
                  .join('')
              }

            </div>

          `
          : ''
      }


      ${
        point.photos.length
          ? `

            <div
              style="
                margin-top:10px;
              "
            >

              <div
                class="response-label"
              >

                SHORESIDE PHOTOS

              </div>


              <div
                class="response-photos"
              >

                ${
                  point.photos
                    .map(
                      (photo, photoIndex) => `

                        <div class="response-photo">
                          <button type="button" class="response-photo-open" ${photoImageAttributes(photo, photoIndex)}>
                            <span aria-hidden="true">▧</span>
                            <span>${escapeHtml(responsePhotoFilename(photo, photoIndex))}</span>
                            <span class="response-photo-hint">Click to preview</span>
                          </button>
                        </div>

                      `
                    )
                    .join('')
                }

              </div>

            </div>

          `
          : ''
      }




      ${
        point.shipComments.length
          ? `

            <div
              style="
                margin-top:10px;
              "
            >

              <div
                class="response-label"
                style="
                  color:var(--status-green);
                "
              >

                SHIPBOARD COMMENTS

              </div>


              ${
                point.shipComments
                  .map(
                    (comment, commentIndex) => `

                      <div
                        class="ship-response-display"
                        style="position:relative;padding-right:${isShipboard() && String(activeReportRecord?.status || 'open') === 'open' ? '38px' : '10px'};"
                      >

                        <strong>

                          ${escapeHtml(
                            comment.name
                          )}:

                        </strong>

                        <div style="margin-top:3px;">
                          ${escapeHtml(comment.text)}
                        </div>
                        ${isShipboard() && String(activeReportRecord?.status || 'open') === 'open' ? `
                          <button type="button" data-delete-green-ship-comment-key="${escapeHtml(point.key)}" data-ship-comment-index="${commentIndex}"
                            aria-label="Delete your ship comment" title="Delete your saved ship comment"
                            style="position:absolute;top:7px;right:7px;width:24px;height:24px;border:1px solid #E4D8E8;border-radius:50%;background:#fff;color:#C41425;font-size:18px;line-height:1;font-weight:800;cursor:pointer;">×</button>
                        ` : ''}
                      </div>

                    `
                  )
                  .join('')
              }

            </div>

          `
          : ''
      }

      ${
        point.shipPhotos && point.shipPhotos.length
          ? `
            <div style="margin-top:10px;">
              <div class="response-label" style="color:var(--status-green);">SHIPBOARD PHOTOS</div>
              <div class="response-photos">
                ${point.shipPhotos.map((photo, photoIndex) => {
                  const mine = isShipboard() && isMyShipPhoto(photo) && String(activeReportRecord?.status || 'open') === 'open';
                  return `
                  <div class="response-photo" style="position:relative;">
                    <button type="button" class="response-photo-open" ${mine ? 'style="padding-right:46px;"' : ''} ${photoImageAttributes(photo, photoIndex)}>
                      <span aria-hidden="true">▧</span>
                      <span>${escapeHtml(responsePhotoFilename(photo, photoIndex))}</span>
                      <span class="response-photo-hint">Click to preview</span>
                    </button>
                    ${mine ? `
                      <button type="button" data-delete-ship-photo-key="${escapeHtml(point.key)}" data-ship-photo-path="${escapeHtml(photoPathOf(photo))}"
                        aria-label="Delete your photo" title="Delete your photo"
                        style="position:absolute;top:50%;right:10px;transform:translateY(-50%);width:26px;height:26px;border:0;border-radius:50%;background:#E10A0A;color:#fff;font-size:17px;line-height:1;font-weight:800;cursor:pointer;">×</button>
                    ` : ''}
                  </div>
                `;}).join('')}
              </div>
            </div>
          `
          : ''
      }


    </div>

  `;

}
/* ============================================================
   OPEN REPORTS
============================================================ */

async function loadOpenReportsScreen(){

  const container =
    document.getElementById(
      'openList'
    );


  if(
    !container
  ){

    return;

  }


  container.innerHTML = `

    <div class="empty">

      Loading open reports...

    </div>

  `;


  try{

    const result =
      await withTimeout(
        getOpenReports(),
        15000,
        'Loading open reports timed out.'
      );


    if(
      !result ||
      !result.success
    ){

      throw (
        result?.error ||
        new Error(
          'Could not load open reports.'
        )
      );

    }


    const reports =
      Array.isArray(
        result.data
      )
        ? result.data
        : [];


    renderOpenReports(
      container,
      reports
    );

  }catch(error){

    console.error(
      'loadOpenReportsScreen:',
      error
    );


    container.innerHTML = `

      <div class="empty">

        Could not load Open Reports.

        <br><br>

        ${escapeHtml(
          error?.message ||
          'Unknown error'
        )}

      </div>

    `;

  }

}


/* ============================================================
   RENDER OPEN REPORTS
============================================================ */

function renderOpenReports(
  container,
  reports
){

  if(
    reports.length ===
    0
  ){

    container.innerHTML = `

      <div class="empty">

        No open reports.

      </div>

    `;


    return;

  }


  container.innerHTML =
    reports
      .map(
        report => `

          <div
            class="report-card red"
          >

            <h3>

              ${escapeHtml(
                report.ship ||
                'Unnamed Ship'
              )}

            </h3>


            <div
              class="report-meta"
              style="
                line-height:1.7;
              "
            >

              <b>Visit:</b>

              ${escapeHtml(
                report.date_on ||
                ''
              )}

              ${
                report.date_off
                  ? ` → ${escapeHtml(
                      report.date_off
                    )}`
                  : ''
              }

              <br>


              <b>Reviewer:</b>

              ${escapeHtml(
                report.reviewer ||
                ''
              )}

            </div>


            <div
              class="report-actions"
            >

              <button
                type="button"
                class="btn-primary"
                data-open-report-id="${escapeHtml(
                  report.id
                )}"
              >

                ${canEditReport(report) ? 'OPEN REPORT' : 'VIEW REPORT'}

              </button>

            </div>

            ${report.submitted_at ? `<div style="margin-top:8px;padding:7px 10px;border-radius:8px;background:#F3EEF6;color:#3C1053;font-size:11px;font-weight:700;line-height:1.4;">&#10003; Sent to Ship Review on ${escapeHtml(new Date(report.submitted_at).toLocaleString())}</div>` : ''}

            ${reportDeleteButton(
              report
            )}

          </div>

        `
      )
      .join('');


  container
    .querySelectorAll(
      '[data-open-report-id]'
    )
    .forEach(
      button => {

        button.addEventListener(
          'click',
          async function(){

            const report =
              reports.find(
                item =>
                  String(
                    item.id
                  ) ===
                  String(
                    button.dataset.openReportId
                  )
              );


            if(
              report
            ){

              await openSavedReport(
                report
              );

            }

          }
        );

      }
    );


  bindAdminDeleteButtons();

}


/* ============================================================
   READ-ONLY REPORT VIEW FOR STANDARD USERS
============================================================ */

async function openReadOnlyReport(report, returnScreen = 'submitted'){
  try{
    if(report?.id && !report?.report_data?.state){
      const detailed = await withTimeout(
        getReport(report.id),
        60000,
        'Loading report details timed out after 60 seconds.'
      );
      if(!detailed?.success || !detailed.data){
        throw (detailed?.error || new Error('Could not load report details.'));
      }
      report = detailed.data;
    }
    currentSubmittedReport = report;
    activeReportRecord = report;
    // PDF/print templates can include the saved ship-side focus requests for this report.
    window.__shipVisitShipFocusRequests = report?.report_data?.shipFocusRequests || {};
  window.__shipVisitCanManageShipFocus = !isShipboard() && String(report?.status || 'open') === 'open';
  window.__shipVisitActiveReportId = report?.id || null;
    summaryReturnScreen = returnScreen;
    loadReport(report);
    const isShipboardOpenReport = isShipboard() && String(report?.status || 'open') === 'open';
    if(isShipboardOpenReport){
      // Normalize the report state against the active checklist without saving it.
      // This ensures every current point is shown while preserving each stored checked flag.
      const normalizedState = JSON.parse(JSON.stringify(getState() || {}));
      const shipboardDisplayReport = {
        ...report,
        report_data: {
          ...(report.report_data || {}),
          state: {
            ...normalizedState,
            // Always show what shoreside saved, straight from the stored report.
            ...(report.report_data?.state?.__leaders_onboard__ ? { __leaders_onboard__: report.report_data.state.__leaders_onboard__ } : {}),
            ...(report.report_data?.state?.__report_general__ ? { __report_general__: report.report_data.state.__report_general__ } : {})
          }
        }
      };
      console.log('Shipboard overview: leaders/general loaded', Boolean(report.report_data?.state?.__leaders_onboard__), (report.report_data?.state?.__report_general__?.comments || []).length);
      renderShipboardOpenReportDepartments(shipboardDisplayReport);
    }else{
      renderCurrentReportSummary(report, false);
    }
    setSummaryMode(true);
    const pdfBtn = document.getElementById('summaryPdfBtn');
    if(pdfBtn){
      pdfBtn.textContent = String(report?.status || 'open') === 'submitted' ? 'Save PDF' : 'Review Report';
    }
    showScreen('summary');
  }catch(error){
    console.error('openReadOnlyReport:', error);
    showError('Could not open this report.', error);
  }
}


/* ============================================================
   OPEN SAVED REPORT
============================================================ */

async function openSavedReport(
  report
){

  try{

    if(report?.id && !report?.report_data?.state){
      const detailed = await withTimeout(getReport(report.id), 60000, 'Loading report details timed out after 60 seconds.');
      if(!detailed?.success || !detailed.data) throw (detailed?.error || new Error('Could not load report details.'));
      report = detailed.data;
    }

    if(isShipboard() || isReviewer()){
      await openReadOnlyReport(report, 'open');
      return;
    }

    if(isReportUser() && !canEditReport(report)){
      await openReadOnlyReport(report, 'open');
      return;
    }

    activeReportRecord = report;
    // Make the persisted ship focus requests available to checklist.js when
    // a shoreside reviewer opens the report in the editable checklist view.
    window.__shipVisitShipFocusRequests = report?.report_data?.shipFocusRequests || {};
  window.__shipVisitCanManageShipFocus = !isShipboard() && String(report?.status || 'open') === 'open';
  window.__shipVisitActiveReportId = report?.id || null;
    loadReport(
      report
    );


    currentSubmittedReport =
      null;


    checklistReturnScreen =
      'open';


    const checklist =
      await getChecklistModule();


    if(
      !checklist
    ){

      return;

    }


    if(
      typeof checklist.updateChecklistHeader ===
      'function'
    ){

      checklist.updateChecklistHeader();

    }


    checklist.renderChecklist();


    showScreen(
      'checklist'
    );

  }catch(error){

    console.error(
      'openSavedReport:',
      error
    );


    showError(
      'Could not open this report.',
      error
    );

  }

}


/* ============================================================
   SHIP RESPONSE SCREEN
============================================================ */

async function loadShipResponsesScreen(){

  const container =
    document.getElementById(
      'responseList'
    );


  if(
    !container
  ){

    return;

  }


  /*
    Render loading only inside the list.
    Header and Back button remain fully active.
  */

  container.innerHTML = `

    <div
      class="empty"
    >

      Loading reports waiting for ship response...

    </div>

  `;


  try{

    const result =
      await withTimeout(
        getShipReviewReports(),
        15000,
        'Loading Ship Response reports timed out.'
      );


    if(
      !result ||
      !result.success
    ){

      throw (
        result?.error ||
        new Error(
          'Could not load Ship Response reports.'
        )
      );

    }


    const reports =
      Array.isArray(
        result.data
      )
        ? result.data
        : [];


    renderShipResponseReports(
      container,
      reports
    );

  }catch(error){

    console.error(
      'loadShipResponsesScreen:',
      error
    );


    container.innerHTML = `

      <div
        class="empty"
      >

        Could not load Ship Response reports.

        <br><br>

        ${escapeHtml(
          error?.message ||
          'Unknown error'
        )}


        <br><br>


        <button
          type="button"
          class="btn-secondary"
          id="retryShipResponsesBtn"
        >

          TRY AGAIN

        </button>

      </div>

    `;


    const retry =
      document.getElementById(
        'retryShipResponsesBtn'
      );


    if(
      retry
    ){

      retry.addEventListener(
        'click',
        loadShipResponsesScreen
      );

    }

  }

}


/* ============================================================
   RENDER SHIP RESPONSE REPORTS
============================================================ */

function renderShipResponseReports(
  container,
  reports
){

  /*
    The Ship Response landing page shows ONE CARD PER REPORT.
    The full report is opened only after clicking OPEN REPORT.
  */

  /*
    EVERY report sent to the ship must appear here.
    A report does NOT need a Follow-Up Needed point
    in order to require ship review and submission.
  */

  const waiting =
    Array.isArray(reports)
      ? reports
      : [];


  currentShipResponseReport =
    null;


  if(
    waiting.length ===
    0
  ){

    container.innerHTML = `

      <div class="empty">

        No reports are currently waiting
        for ship response.

      </div>

    `;


    return;

  }


  container.innerHTML =
    waiting
      .map(
        renderShipResponseReportCard
      )
      .join('');


  bindShipResponseButtons();

}


/* ============================================================
   SHIP RESPONSE REPORT CARD
============================================================ */

function renderShipResponseReportCard(
  report
){

  return `

    <div
      class="report-card blue"
    >

      <h3>

        ${escapeHtml(
          report.ship ||
          'Unnamed Ship'
        )}

      </h3>


      <div
        class="report-meta"
        style="
          line-height:1.7;
        "
      >

        <b>Visit:</b>

        ${escapeHtml(
          report.date_on ||
          ''
        )}

        ${
          report.date_off
            ? ` → ${escapeHtml(
                report.date_off
              )}`
            : ''
        }

        <br>


        <b>Reviewer:</b>

        ${escapeHtml(
          report.reviewer ||
          ''
        )}

        <br>


      </div>


      <div
        class="response-status"
      >

        ${isReportUser() ? 'IN REVIEW • READ ONLY' : 'IN REVIEW • OPEN TO ADD SHIP COMMENTS AND SUBMIT'}

      </div>


      <button
        type="button"
        class="btn-primary open-ship-response-report"
        data-open-response-report-id="${escapeHtml(
          report.id
        )}"
        style="
          margin-top:12px;
        "
      >

        ${isReportUser() ? 'VIEW REPORT' : 'OPEN REPORT'}

      </button>


      ${
        canDeleteReport(report)
          ? `

            <button
              type="button"
              class="admin-delete"
              data-response-delete-id="${escapeHtml(
                report.id
              )}"
              style="
                width:100%;
                min-height:38px;
                margin-top:8px;
                padding:8px 10px;
                border:1px solid #CC0000;
                border-radius:7px;
                background:#FFFFFF;
                color:#CC0000;
                font-family:inherit;
                font-size:9px;
                font-weight:800;
                cursor:pointer;
              "
            >

              DELETE REPORT

            </button>

          `
          : ''
      }

    </div>

  `;

}


/* ============================================================
   OPEN FULL SHIP RESPONSE REPORT
============================================================ */

async function openShipResponseReport(
  report
){

  if(report?.id && !report?.report_data?.state){
    const detailed = await withTimeout(getReport(report.id), 60000, 'Loading report details timed out after 60 seconds.');
    if(!detailed?.success || !detailed.data){
      showError('Could not open the ship response report.', detailed?.error || null);
      return;
    }
    report = detailed.data;
  }

  if(
    !report
  ){

    return;

  }


  currentShipResponseReport =
    report;


  const container =
    document.getElementById(
      'responseList'
    );


  if(
    !container
  ){

    return;

  }


  const points =
    getReportPoints(
      report,
      true
    );


  container.innerHTML = `

    <div
      style="
        margin-bottom:14px;
      "
    >

      ${
        shipResponseLinkMode
          ? ''
          : `
            <button
              type="button"
              class="btn-secondary"
              id="shipResponseListBackBtn"
              style="
                margin-bottom:12px;
              "
            >
              ← Back to Reports
            </button>
          `
      }


      <div
        class="report-card blue"
        style="
          margin-bottom:0;
        "
      >

        <h3>

          ${escapeHtml(
            report.ship ||
            'Unnamed Ship'
          )}

        </h3>


        <div
          class="report-meta"
          style="
            line-height:1.7;
          "
        >

          <b>Visit:</b>

          ${escapeHtml(
            report.date_on ||
            ''
          )}

          ${
            report.date_off
              ? ` → ${escapeHtml(
                  report.date_off
                )}`
              : ''
          }

          <br>


          <b>Reviewer:</b>

          ${escapeHtml(
            report.reviewer ||
            ''
          )}

        </div>


        <div
          class="response-status"
          style="
            margin-top:9px;
          "
        >

          FULL REPORT — SHIP RESPONSE

        </div>

      </div>

    </div>


    <div>

      ${
        SECTIONS
          .map(
            section => {

              const sectionPoints =
                points.filter(
                  point =>
                    point.section ===
                    section.title
                );


              const generalComments =
                getDepartmentGeneralCommentsFromReport(
                  report,
                  section.id
                );


              if(
                sectionPoints.length === 0 &&
                generalComments.length === 0
              ){

                return '';

              }


              return `

                <div
                  style="
                    margin-top:20px;
                  "
                >

                  <div
                    style="
                      margin-bottom:10px;
                      padding-bottom:7px;
                      border-bottom:2px solid var(--vv-red);
                      color:var(--vv-squid);
                      font-size:15px;
                      font-weight:800;
                    "
                  >

                    ${escapeHtml(
                      section.title
                    )}

                  </div>


                  ${
                    generalComments.length
                      ? `

                        <div
                          style="
                            margin-bottom:10px;
                            padding:10px 12px;
                            border-left:4px solid var(--vv-squid);
                            border-radius:8px;
                            background:#F8F5FA;
                          "
                        >

                          <div
                            style="
                              color:var(--vv-squid);
                              font-size:9px;
                              font-weight:800;
                              letter-spacing:.04em;
                            "
                          >

                            GENERAL COMMENTS

                          </div>


                          ${
                            generalComments
                              .map(
                                comment => `

                                  <div
                                    style="
                                      margin-top:7px;
                                      font-size:11px;
                                      line-height:1.5;
                                      color:var(--vv-body);
                                    "
                                  >

                                    <strong>
                                      ${escapeHtml(
                                        comment.name ||
                                        'Reviewer'
                                      )}:
                                    </strong>

                                    ${escapeHtml(
                                      comment.text ||
                                      ''
                                    )}

                                  </div>

                                `
                              )
                              .join('')
                          }

                        </div>

                      `
                      : ''
                  }


                  ${
                    sectionPoints
                      .map(
                        point =>
                          renderShipResponsePoint(
                            report.id,
                            point
                          )
                      )
                      .join('')
                  }

                </div>

              `;

            }
          )
          .join('')
      }

    </div>


    <button
      type="button"
      class="btn-primary submit-ship-response"
      data-response-report-id="${escapeHtml(
        report.id
      )}"
      style="
        margin-top:20px;
      "
    >

      Submit Report

    </button>


    ${
      isAdmin()
        ? `

          <button
            type="button"
            class="admin-delete"
            data-response-delete-id="${escapeHtml(
              report.id
            )}"
            style="
              width:100%;
              min-height:38px;
              margin-top:8px;
              padding:8px 10px;
              border:1px solid #CC0000;
              border-radius:7px;
              background:#FFFFFF;
              color:#CC0000;
              font-family:inherit;
              font-size:9px;
              font-weight:800;
              cursor:pointer;
            "
          >

            DELETE REPORT

          </button>

        `
        : ''
    }

  `;


  const back =
    document.getElementById(
      'shipResponseListBackBtn'
    );


  if(
    back
  ){

    back.addEventListener(
      'click',
      async function(){

        await loadShipResponsesScreen();

      }
    );

  }


  bindShipResponseButtons();

  hydratePhotoElements(container);

}


/* ============================================================
   SHIP RESPONSE POINT
============================================================ */

function renderShipResponsePoint(
  reportId,
  point
){

  return `

    <div
      class="response-point"
      style="
        margin-top:14px;
        padding-top:14px;
        border-top:1px solid var(--vv-line);
      "
    >

      <div
        class="response-section"
      >

        ${escapeHtml(
          point.section
        )}

      </div>


      <div
        style="
          margin-top:4px;
          color:var(--vv-body);
          font-size:13px;
          line-height:1.45;
          font-weight:700;
        "
      >

        ${escapeHtml(
          point.text
        )}

      </div>


      <div
        class="status ${
          point.followUpNeeded
            ? 'blue'
            : 'green'
        }"
        style="
          margin-top:7px;
        "
      >

        ${
          point.followUpNeeded
            ? 'FOLLOW-UP NEEDED FROM SHIP'
            : 'CHECKED — NO SHIP RESPONSE REQUIRED'
        }

      </div>


      <!-- ORIGINAL REVIEWER COMMENT -->

      ${
        point.comments.length
          ? `

            <div
              style="
                margin-top:10px;
              "
            >

              <div
                class="response-label"
              >

                SHORESIDE COMMENTS

              </div>


              ${
                point.comments
                  .map(
                    comment => `

                      <div
                        class="comment"
                      >

                        <strong>

                          ${escapeHtml(
                            comment.name ||
                            'Reviewer'
                          )}:

                        </strong>


                        <div
                          style="
                            margin-top:3px;
                          "
                        >

                          ${escapeHtml(
                            comment.text ||
                            ''
                          )}

                        </div>

                      </div>

                    `
                  )
                  .join('')
              }

            </div>

          `
          : `

            <div
              style="
                margin-top:8px;
                color:var(--vv-gray);
                font-size:9px;
              "
            >

              No reviewer comment was entered.

            </div>

          `
      }


      <!-- ORIGINAL REVIEWER PHOTO -->

      ${
        point.photos.length
          ? `

            <div
              style="
                margin-top:10px;
              "
            >

              <div
                class="response-label"
              >

                SHORESIDE PHOTOS

              </div>


              <div
                class="response-photos"
              >

                ${
                  point.photos
                    .map(
                      (photo, photoIndex) => `

                        <div class="response-photo">
                          <button type="button" class="response-photo-open" ${photoImageAttributes(photo, photoIndex)}>
                            <span aria-hidden="true">▧</span>
                            <span>${escapeHtml(responsePhotoFilename(photo, photoIndex))}</span>
                            <span class="response-photo-hint">Click to preview</span>
                          </button>
                        </div>

                      `
                    )
                    .join('')
                }

              </div>

            </div>

          `
          : ''
      }




      <!-- EXISTING SHIP RESPONSES -->

      ${
        point.shipComments.length
          ? `

            <div
              style="
                margin-top:10px;
              "
            >

              <div
                class="response-label"
                style="
                  color:var(--status-green);
                "
              >

                SHIPBOARD COMMENTS

              </div>


              ${
                point.shipComments
                  .map(
                    comment => `

                      <div
                        class="ship-response-display"
                      >

                        <strong>

                          ${escapeHtml(
                            comment.name ||
                            'Ship'
                          )}:

                        </strong>


                        <div
                          style="
                            margin-top:3px;
                          "
                        >

                          ${escapeHtml(
                            comment.text ||
                            ''
                          )}

                        </div>

                      </div>

                    `
                  )
                  .join('')
              }

            </div>

          `
          : ''
      }


      ${
        point.shipPhotos && point.shipPhotos.length
          ? `
            <div style="margin-top:10px;">
              <div class="response-label">SHIPBOARD PHOTOS</div>
              <div class="response-photos">
                ${point.shipPhotos.map((photo, photoIndex) => `
                  <div class="response-photo">
                    <button type="button" class="response-photo-open" ${photoImageAttributes(photo, photoIndex)}>
                      <span aria-hidden="true">▧</span>
                      <span>${escapeHtml(responsePhotoFilename(photo, photoIndex))}</span>
                      <span class="response-photo-hint">Click to preview</span>
                    </button>
                  </div>
                `).join('')}
              </div>
            </div>
          `
          : ''
      }


      <!-- SHIP INPUT ONLY FOR FOLLOW-UP -->

      ${
        point.followUpNeeded
          ? `

            <div
              class="field"
              style="
                margin-top:11px;
                margin-bottom:0;
              "
            >

              <label>

                SHIP COMMENT

              </label>


              <textarea
                class="ship-response-input"
                data-response-report="${escapeHtml(
                  reportId
                )}"
                data-response-key="${escapeHtml(
                  point.key
                )}"
                placeholder="Enter ship response"
              ></textarea>

            </div>

          `
          : ''
      }


    </div>

  `;

}


/* ============================================================
   SHIP RESPONSE EVENTS
============================================================ */

function bindShipResponseButtons(){

  document
    .querySelectorAll(
      '.open-ship-response-report'
    )
    .forEach(
      button => {

        if(
          button.dataset.openResponseBound === 'true'
        ){

          return;

        }


        button.dataset.openResponseBound = 'true';

        button.addEventListener(
          'click',
          async function(){

            const reportId =
              button.dataset.openResponseReportId;


            const result =
              await withTimeout(
                getReport(reportId),
                15000,
                'Loading report timed out.'
              );


            if(
              !result ||
              !result.success ||
              !result.data
            ){

              showError(
                'Could not open this report.',
                result?.error || null
              );

              return;

            }


            if(isReportUser()){
              await openReadOnlyReport(result.data, 'responses');
            }else{
              openShipResponseReport(
                result.data
              );
            }

          }
        );

      }
    );


  document
    .querySelectorAll(
      '.submit-ship-response'
    )
    .forEach(
      button => {

        button.addEventListener(
          'click',
          async function(){

            await submitShipResponseForReport(
              button.dataset.responseReportId
            );

          }
        );

      }
    );


  document
    .querySelectorAll(
      '[data-response-delete-id]'
    )
    .forEach(
      button => {

        if(
          button.dataset.adminDeleteBound === 'true'
        ){

          return;

        }


        button.dataset.adminDeleteBound = 'true';

        button.addEventListener(
          'click',
          async function(
            event
          ){

            event.stopPropagation();

            await handleAdminDeleteReport(
              button.dataset.responseDeleteId
            );

          }
        );

      }
    );

}


/* ============================================================
   DELETE SHIP RESPONSE REPORT
============================================================ */

async function deleteShipResponseReport(
  reportId
){

  if(
    !isAdmin()
  ){

    alert(
      'Administrator access required.'
    );


    return;

  }


  if(
    !reportId
  ){

    alert(
      'Report ID is missing.'
    );


    return;

  }


  const confirmed =
    window.confirm(
      'Delete this report permanently?'
    );


  if(
    !confirmed
  ){

    return;

  }


  try{

    const module =
      await import(
        './supabase.js'
      );


    if(
      typeof module.deleteReport !==
      'function'
    ){

      throw new Error(
        'deleteReport is not available in supabase.js.'
      );

    }


    const result =
      await withTimeout(
        module.deleteReport(
          reportId
        ),
        15000,
        'Delete operation timed out.'
      );


    if(
      !result ||
      !result.success
    ){

      throw (
        result?.error ||
        new Error(
          'Could not delete the report.'
        )
      );

    }


    showToast(
      'REPORT DELETED'
    );


    await loadShipResponsesScreen();

  }catch(error){

    console.error(
      'deleteShipResponseReport:',
      error
    );


    showError(
      'Could not delete the report.',
      error
    );

  }

}


/* ============================================================
   ADMIN DELETE HANDLER
============================================================ */

function bindAdminDeleteButtons(){

  document
    .querySelectorAll(
      '[data-admin-delete]'
    )
    .forEach(
      button => {

        if(
          button.dataset.adminDeleteBound === 'true'
        ){

          return;

        }


        button.dataset.adminDeleteBound = 'true';


        button.addEventListener(
          'click',
          async function(event){

            event.stopPropagation();

            await handleAdminDeleteReport(
              button.dataset.adminDelete
            );

          }
        );

      }
    );

}


async function handleAdminDeleteReport(
  reportId
){

  if(!isAdmin() && !isReportUser()){
    alert('You do not have permission to delete this report.');
    return;
  }


  if(
    !reportId
  ){

    alert(
      'Report ID is missing.'
    );

    return;

  }


  if(
    !window.confirm(
      'Delete this report permanently?'
    )
  ){

    return;

  }


  try{

    const module =
      await import(
        './supabase.js'
      );

    if(!isAdmin()){
      const ownerResult = await module.getReportOwnership(reportId);
      const reportForAccessCheck = ownerResult?.data || null;
      const isOwner = Boolean(
        reportForAccessCheck?.created_by &&
        String(reportForAccessCheck.created_by) === String(currentAuthUserId || '')
      );
      const isAssignedReviewer = isNamedReviewerForReport(reportForAccessCheck);
      if(!ownerResult?.success || (!isOwner && !isAssignedReviewer)){
        throw new Error('You can delete only a report you created or one assigned to you in the Reviewer field.');
      }
    }

    if(
      typeof module.deleteReport !==
      'function'
    ){

      throw new Error(
        'deleteReport is not available in supabase.js.'
      );

    }


    const result =
      await withTimeout(
        module.deleteReport(reportId),
        15000,
        'Delete operation timed out.'
      );


    if(
      !result ||
      !result.success
    ){

      throw (
        result?.error ||
        new Error(
          'Could not delete the report.'
        )
      );

    }


    showToast(
      'REPORT DELETED'
    );


    await loadOpenReportsScreen();
    await loadSubmittedReportsScreen();
    await loadShipResponsesScreen();

  }catch(error){

    console.error(
      'handleAdminDeleteReport:',
      error
    );


    showError(
      'Could not delete the report.',
      error
    );

  }

}


/* ============================================================
   SUBMIT SHIP RESPONSE
============================================================ */

async function submitShipResponseForReport(
  reportId
){

  try{

    const current =
      await withTimeout(
        getReport(
          reportId
        ),
        15000,
        'Loading report timed out.'
      );


    if(
      !current ||
      !current.success ||
      !current.data
    ){

      throw (
        current?.error ||
        new Error(
          'Could not load report.'
        )
      );

    }


    const newState =
      JSON.parse(
        JSON.stringify(
          current.data
            ?.report_data
            ?.state ||
          {}
        )
      );


    const inputs =
      document.querySelectorAll(
        `[data-response-report="${cssEscape(
          reportId
        )}"]`
      );


    let added =
      0;


    inputs.forEach(
      input => {

        const text =
          input.value.trim();


        if(
          !text
        ){

          return;

        }


        const key =
          input.dataset.responseKey;


        if(
          !newState[key]
        ){

          return;

        }


        if(
          !Array.isArray(
            newState[key].shipComments
          )
        ){

          newState[key].shipComments =
            [];

        }


        newState[key].shipComments.push({

          name:
            'Ship',

          text,

          timestamp:
            new Date().toISOString()

        });


        added++;

      }
    );


    /*
      Ship responses are required only for points
      explicitly marked Follow-Up Needed.
      A report with zero follow-ups can still be
      submitted after the ship reviews the full report.
    */

    const incomplete =
      Object.values(
        newState
      )
      .filter(
        item =>
          item &&
          item.checked &&
          item.followUpNeeded &&
          !(
            Array.isArray(
              item.shipComments
            ) &&
            item.shipComments.length >
            0
          )
      );


    if(
      incomplete.length >
      0
    ){

      alert(
        `${incomplete.length} follow-up point(s) still need a ship response.`
      );


      return;

    }


    if(
      !window.confirm(
        'Submit Ship Response?\n\n' +
        'The report will move to Submitted Reports.'
      )
    ){

      return;

    }


    const result =
      await withTimeout(
        submitShipResponse({

          reportId,

          state:
            newState

        }),
        15000,
        'Submitting Ship Response timed out.'
      );


    if(
      !result ||
      !result.success
    ){

      throw (
        result?.error ||
        new Error(
          'Could not submit Ship Response.'
        )
      );

    }


    showToast(
      'SHIP RESPONSE SUBMITTED'
    );


    await loadShipResponsesScreen();

  }catch(error){

    console.error(
      'submitShipResponseForReport:',
      error
    );


    showError(
      'Could not submit Ship Response.',
      error
    );

  }

}


/* ============================================================
   SUBMITTED REPORTS
============================================================ */

async function loadSubmittedReportsScreen(){

  const container =
    document.getElementById(
      'reportList'
    );


  if(
    !container
  ){

    return;

  }


  container.innerHTML = `

    <div class="empty">

      Loading submitted reports...

    </div>

  `;


  try{

    const result =
      await withTimeout(
        getSubmittedReports(),
        15000,
        'Loading submitted reports timed out.'
      );


    if(
      !result ||
      !result.success
    ){

      throw (
        result?.error ||
        new Error(
          'Could not load submitted reports.'
        )
      );

    }


    const reports =
      Array.isArray(
        result.data
      )
        ? result.data
        : [];


    renderSubmittedReports(
      container,
      reports
    );

  }catch(error){

    console.error(
      'loadSubmittedReportsScreen:',
      error
    );


    container.innerHTML = `

      <div class="empty">

        Could not load Submitted Reports.

        <br><br>

        ${escapeHtml(
          error?.message ||
          'Unknown error'
        )}

      </div>

    `;

  }

}


/* ============================================================
   RENDER SUBMITTED REPORTS
============================================================ */

function renderSubmittedReports(
  container,
  reports
){

  if(
    reports.length ===
    0
  ){

    container.innerHTML = `

      <div class="empty">

        No submitted reports.

      </div>

    `;


    return;

  }


  /*
    Three cards across on desktop comes from
    #reportList CSS.
  */

  container.innerHTML =
    reports
      .map(
        report => `

          <div
            class="submitted-card"
          >

            <h2>

              ${escapeHtml(
                report.ship ||
                'Unnamed Ship'
              )}

            </h2>


            <p>

              <b>Visit:</b>

              ${escapeHtml(
                report.date_on ||
                ''
              )}

              ${
                report.date_off
                  ? ` → ${escapeHtml(
                      report.date_off
                    )}`
                  : ''
              }

            </p>


            <p>

              <b>Reviewer:</b>

              ${escapeHtml(
                report.reviewer ||
                ''
              )}

            </p>


            <p>

              <b>Submitted:</b>

              ${formatSubmittedDate(
                report.submitted_at ||
                report.updated_at
              )}

            </p>


            <div
              class="submitted-status"
              style="
                margin-top:5px;
              "
            >

              SUBMITTED

            </div>


            <button
              type="button"
              class="btn-primary"
              data-submitted-review-id="${escapeHtml(
                report.id
              )}"
              style="
                margin-top:12px;
              "
            >

              ${(isReportUser() || isShipboard()) ? 'VIEW REPORT' : 'REVIEW REPORT'}

            </button>

            ${reportDeleteButton(
              report
            )}

          </div>

        `
      )
      .join('');


  container
    .querySelectorAll(
      '[data-submitted-review-id]'
    )
    .forEach(
      button => {

        button.addEventListener(
          'click',
          async function(){

            const report =
              reports.find(
                item =>
                  String(
                    item.id
                  ) ===
                  String(
                    button.dataset.submittedReviewId
                  )
              );


            if(
              report
            ){

              await openSubmittedReport(
                report
              );

            }

          }
        );

      }
    );


  bindAdminDeleteButtons();

}


/* ============================================================
   OPEN SUBMITTED REPORT
============================================================ */

let submittedPdfUrl = '';
let submittedPdfToken = 0;

/* Submitted reports: the page is the finished PDF, with every comment and photo. */
async function renderSubmittedReportPdf(container, report, opts = {}){
  const token = ++submittedPdfToken;
  container.innerHTML = `
    <div style="padding:24px;text-align:center;color:var(--vv-squid);font-weight:800;font-size:14px;">
      Preparing the report PDF with all photos…
      <div style="margin-top:6px;font-weight:400;font-size:12px;color:var(--vv-gray);">
        This can take a moment when the report has many photos.
      </div>
    </div>`;
  try{
    const pdf = await getPDFModule();
    if(!pdf) throw new Error('The PDF module could not be loaded.');
    const meta = {
      ...(report?.report_data?.meta || {}),
      ship: report?.ship || report?.report_data?.meta?.ship || '',
      dateOn: report?.date_on || report?.report_data?.meta?.dateOn || '',
      dateOff: report?.date_off || report?.report_data?.meta?.dateOff || '',
      reviewer: report?.reviewer || report?.report_data?.meta?.reviewer || ''
    };
    const result = await pdf.generatePDF({
      preview: true,
      state: report?.report_data?.state || {},
      meta
    });
    if(token !== submittedPdfToken) return;
    if(!result || !result.url) throw new Error('The PDF could not be created.');
    if(submittedPdfUrl) URL.revokeObjectURL(submittedPdfUrl);
    submittedPdfUrl = result.url;
    container.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;margin-bottom:10px;">
        <div style="color:var(--vv-squid);font-size:15px;font-weight:800;">${escapeHtml(opts.title || 'SUBMITTED REPORT')} — ${escapeHtml(meta.ship)}</div>
        <div style="display:flex;gap:8px;">
          ${opts.onBack ? '<button type="button" id="reportPdfBackBtn" style="padding:8px 12px;border:1px solid #D9CFE0;border-radius:8px;background:#fff;color:var(--vv-squid);font-size:12px;font-weight:800;cursor:pointer;">← BACK TO POINTS</button>' : ''}
          <a href="${submittedPdfUrl}" target="_blank" rel="noopener"
             style="padding:8px 12px;border:1px solid #D9CFE0;border-radius:8px;background:#fff;color:var(--vv-squid);font-size:12px;font-weight:800;text-decoration:none;">OPEN IN NEW TAB</a>
          <a href="${submittedPdfUrl}" download="${escapeHtml(result.fileName || 'Ship_Visit_Report.pdf')}"
             style="padding:8px 12px;border:1px solid #D9CFE0;border-radius:8px;background:#fff;color:var(--vv-squid);font-size:12px;font-weight:800;text-decoration:none;">DOWNLOAD PDF</a>
        </div>
      </div>
      <iframe src="${submittedPdfUrl}" title="Submitted report PDF"
        style="width:100%;height:80vh;min-height:480px;border:1px solid #E7E1EA;border-radius:8px;background:#fff;"></iframe>`;
    const backBtn = document.getElementById('reportPdfBackBtn');
    if(backBtn && opts.onBack) backBtn.addEventListener('click', opts.onBack);
  }catch(error){
    console.error('Submitted report PDF failed:', error);
    if(token !== submittedPdfToken) return;
    container.innerHTML = `
      <div style="padding:18px;border:1px solid #E10A0A;border-radius:8px;color:#C41425;font-size:13px;line-height:1.5;">
        <b>The PDF could not be prepared.</b><br>${escapeHtml(error?.message || 'Unknown error')}
      </div>`;
  }
}


async function openSubmittedReport(
  report
){

  try{

    if(report?.id && !report?.report_data?.state){
      const detailed = await withTimeout(getReport(report.id), 60000, 'Loading report details timed out after 60 seconds.');
      if(!detailed?.success || !detailed.data) throw (detailed?.error || new Error('Could not load submitted report details.'));
      report = detailed.data;
    }

    currentSubmittedReport =
      report;


    summaryReturnScreen =
      'submitted';


    loadReport(
      report
    );


    const container =
      document.getElementById(
        'report-overall-content'
      );


    if(
      container
    ){

      // Submitted reports are shown as the finished PDF only (all photos included).
      renderSubmittedReportPdf(container, report);

    }


    setSummaryMode(
      true
    );


    showScreen(
      'summary'
    );

  }catch(error){

    console.error(
      'openSubmittedReport:',
      error
    );


    showError(
      'Could not open the submitted report.',
      error
    );

  }

}


/* ============================================================
   FOLLOW-UP VIEW
============================================================ */

async function openSubmittedFollowUps(
  report
){

  try{

    if(report?.id && !report?.report_data?.state){
      const detailed = await withTimeout(getReport(report.id), 60000, 'Loading report details timed out after 60 seconds.');
      if(!detailed?.success || !detailed.data) throw (detailed?.error || new Error('Could not load report details.'));
      report = detailed.data;
    }

    currentSubmittedReport =
      report;


    loadReport(
      report
    );


    const container =
      document.getElementById(
        'report-followups-content'
      );


    if(
      !container
    ){

      return;

    }


    const points =
      getReportPoints(
        report,
        true
      )
      .filter(
        point =>
          point.followUpNeeded
      );


    if(
      points.length ===
      0
    ){

      container.innerHTML = `

        <div class="empty">

          No Follow-Up Needed points.

        </div>

      `;


      showScreen(
        'followups'
      );


      return;

    }


    container.innerHTML =
      points
        .map(
          renderSummaryPoint
        )
        .join('');


    showScreen(
      'followups'
    );

  }catch(error){

    console.error(
      'openSubmittedFollowUps:',
      error
    );


    showError(
      'Could not open follow-up points.',
      error
    );

  }

}


/* ============================================================
   FOLLOW-UP BUTTON
============================================================ */

function bindFollowUpButtons(){

  bindClick(
    'followupPdfBtn',
    async function(){

      if(
        !currentSubmittedReport
      ){

        alert(
          'No report selected.'
        );


        return;

      }


      const pdf =
        await getPDFModule();


      if(
        !pdf
      ){

        return;

      }


      try{

        pdf.generateFollowUpPDF(
          currentSubmittedReport
        );

      }catch(error){

        console.error(
          'followupPdfBtn:',
          error
        );


        showError(
          'Could not save Follow-Up PDF.',
          error
        );

      }

    }
  );

}


/* ============================================================
   PDF
============================================================ */

function bindPDFButtons(){

  bindClick(
    'pdfBtn',
    async function(){

      const pdf =
        await getPDFModule();


      if(
        !pdf
      ){

        return;

      }


      try{

        await pdf.generatePDF();

      }catch(error){

        console.error(
          'pdfBtn:',
          error
        );


        showError(
          'Could not save PDF.',
          error
        );

      }

    }
  );

}


/* ============================================================
   HEADER BACK BUTTONS
============================================================ */

function bindHeaderBackButtons(){

  /*
    These are bound during initial application startup.
    They do NOT wait for database calls.
  */

  bindClick(
    'setupHeaderBack',
    function(){

      showScreen(
        'home'
      );

    }
  );


  bindClick(
    'checklistHeaderBack',
    async function(){

      if(
        checklistReturnScreen ===
        'open'
      ){

        showScreen(
          'open'
        );


        await loadOpenReportsScreen();


        return;

      }


      showScreen(
        'home'
      );

    }
  );


  bindClick(
    'summaryHeaderBack',
    async function(){
      if(summaryReturnScreen === 'submitted'){
        showScreen('submitted');
        await loadSubmittedReportsScreen();
        return;
      }
      if(summaryReturnScreen === 'open'){
        showScreen('open');
        await loadOpenReportsScreen();
        return;
      }
      if(summaryReturnScreen === 'responses'){
        showScreen('responses');
        await loadShipResponsesScreen();
        return;
      }
      showScreen('checklist');
    }
  );


  bindClick(
    'followupsHeaderBack',
    async function(){

      showScreen(
        'submitted'
      );


      await loadSubmittedReportsScreen();

    }
  );


  /*
    THIS IS THE RED BACK BUTTON IN SHIP RESPONSE.
    It is deliberately bound directly during initialization.
  */

  bindClick(
    'responsesHeaderBack',
    function(){

      if(
        shipResponseLinkMode
      ){

        return;

      }

      showScreen(
        'home'
      );

    }
  );


  bindClick(
    'openHeaderBack',
    function(){

      showScreen(
        'home'
      );

    }
  );


  bindClick(
    'submittedHeaderBack',
    function(){

      showScreen(
        'home'
      );

    }
  );

}


/* ============================================================
   ADMIN
============================================================ */

function bindAdminButton(){
  const button = document.getElementById('adminButton');
  if(!button || button.dataset.authBound === 'true') return;
  button.dataset.authBound = 'true';
  button.addEventListener('click', async function(){
    if(!window.confirm('Sign out of Ship Visit Report?')) return;
    try{ await signOutUser(); }
    catch(error){ console.error('Sign out failed:', error); }
    currentAppRole = null;
    currentAuthUserId = null;
    currentAuthUserEmail = '';
    activeReportRecord = null;
    adminMode = false;
    shipResponseLinkMode = false;
    currentSubmittedReport = null;
    currentShipResponseReport = null;
    const email = document.getElementById('loginEmail');
    if(email) email.value = '';
    const password = document.getElementById('loginPassword');
    if(password) password.value = '';
    showLoginMessage('');
    showScreen('login');
  });
}

function updateAdminButton(){
  const button = document.getElementById('adminButton');
  if(button){
    button.textContent = 'SIGN OUT';
    button.style.background = '#FFFFFF';
    button.style.color = '#3C1053';
    button.style.borderColor = '#3C1053';
    button.style.display = currentAppRole ? '' : 'none';
  }
  applyRoleUI();
}

function restoreAdminMode(){
  // Access is determined by Supabase Auth and app_user_roles, never sessionStorage.
  adminMode = isAdmin();
}

function bindPhotoMigrationButton(){
  const button = document.getElementById('migratePhotosButton');
  if(!button || button.dataset.bound === 'true') return;
  button.dataset.bound = 'true';
  button.textContent = 'OPTIMIZE PHOTOS FOR CLICK-TO-LOAD';
  button.addEventListener('click', async function(){
    if(!isAdmin()){
      alert('Administrator access required.');
      return;
    }
    const defaultId = '9a36fd0b-2bfd-4ced-af6b-abbbd9e640f2';
    const reportId = window.prompt('Enter the open report ID whose embedded photos should be optimized for click-to-load:', defaultId);
    if(!reportId) return;
    if(!window.confirm('Move embedded photos into private, access-controlled photo records and replace the large image data in the report with small references? After this, each photo is fetched only when clicked. This change is transactional; continue?')) return;
    const oldText = button.textContent;
    button.disabled = true;
    button.textContent = 'OPTIMIZING PHOTOS…';
    try{
      const result = await migrateEmbeddedPhotosToStorage(reportId.trim(), progress => {
        button.textContent = 'OPTIMIZING PHOTOS…';
      });
      if(!result?.success) throw (result?.error || new Error('Photo migration failed.'));
      alert(`${result.migrated} photo(s) prepared for click-to-load. The report now stores small references rather than full image data. Reopen the report, click several photos, and verify the PDF before making other changes.`);
      await loadOpenReportsScreen();
    }catch(error){
      console.error('Legacy photo migration failed:', error);
      alert('Photo migration failed. The original report data was kept.\n\n' + (error?.message || 'Unknown error'));
    }finally{
      button.disabled = false;
      button.textContent = 'OPTIMIZE PHOTOS FOR CLICK-TO-LOAD';
    }
  });
}


/* ============================================================
   UTILITIES
============================================================ */

function formatSubmittedDate(
  value
){

  if(
    !value
  ){

    return '';

  }


  try{

    return new Date(
      value
    ).toLocaleString();

  }catch(
    _error
  ){

    return String(
      value
    );

  }

}


function cssEscape(
  value
){

  const text =
    String(
      value ?? ''
    );


  if(
    window.CSS &&
    typeof window.CSS.escape ===
    'function'
  ){

    return window.CSS.escape(
      text
    );

  }


  return text.replace(
    /(["\\])/g,
    '\\$1'
  );

}


function withTimeout(
  promise,
  milliseconds,
  message
){

  let timer = null;


  const timeout =
    new Promise(
      (
        _resolve,
        reject
      ) => {

        timer =
          setTimeout(
            function(){

              reject(
                new Error(
                  message
                )
              );

            },
            milliseconds
          );

      }
    );


  return Promise.race(
    [
      promise,
      timeout

    ]
  )
  .finally(
    function(){

      if(
        timer
      ){

        clearTimeout(
          timer
        );

      }

    }
  );

}


function escapeHtml(
  value
){

  return String(
    value ?? ''
  ).replace(
    /[&<>"']/g,
    function(character){

      const map = {

        '&':'&amp;',

        '<':'&lt;',

        '>':'&gt;',

        '"':'&quot;',

        "'":'&#39;'

      };


      return map[
        character
      ];

    }
  );

}


function showError(
  message,
  error = null
){

  console.error(
    message,
    error
  );


  alert(
    message +
    (
      error?.message
        ? `\n\n${error.message}`
        : ''
    )
  );

}


function showToast(
  message
){

  if(
    typeof window.showToast ===
    'function'
  ){

    window.showToast(
      message
    );


    return;

  }


  console.log(
    message
  );

}


/* ============================================================
   GLOBAL ERROR LOGGING
============================================================ */

window.addEventListener(
  'error',
  function(
    event
  ){

    console.error(
      'Ship Visit Report error:',
      event.error ||
      event.message
    );

  }
);


window.addEventListener(
  'unhandledrejection',
  function(
    event
  ){

    console.error(
      'Ship Visit Report promise error:',
      event.reason
    );

  }
);


/* ============================================================
   EXPORTS
============================================================ */

export {

  getChecklistModule,

  getPDFModule,

  saveCurrentReport,

  loadOpenReportsScreen,

  loadSubmittedReportsScreen,

  loadShipResponsesScreen,

  openSavedReport,

  openSubmittedReport,

  openSubmittedFollowUps

};
