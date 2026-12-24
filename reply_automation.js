const {
  getSetting,
  setSetting,
  insertReplyDraft,
  findReplyByMessageId,
  setReplyStatus,
} = require('./db_auth');
const { isImapConfigured, fetchImapMetadata, fetchImapEmailByUid, getOnlyLoadedUserId } = require('./imap_reader');
const { MailAgent } = require('./agent_engine');
const { htmlToEditableText, getSignatureSettings, formatReplyEmailHtml } = require('./reply_formatter');

/**
 * Background inbox automation.
 *
 * Every 10 seconds (when enabled) it scans the IMAP inbox for NEW mail
 * (higher UID than the last scan), analyzes it and - if allowed - drafts an
 * AI reply into the reply queue. With autoSend enabled the reply is sent
 * immediately; otherwise it waits in the queue until a human approves it.
 *
 * Config (app_settings "reply_automation"):
 *   { enabled: false, autoDraft: true, autoSend: false }
 */

const CONFIG_KEY = 'reply_automation';
const LAST_UID_KEY = 'reply_last_uid';
const SCAN_INTERVAL_MS = 10000;

let timer = null;
let currentScan = null;
let deps = {
  getProfile: () => ({}),
  getOwnAddress: () => '',
  sendReply: null, // async ({ toEmail, subject, body, inReplyTo }) => { ok, message }
};

async function getAutomationConfig() {
  const raw = await getSetting(CONFIG_KEY);
  const parsed = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : {};
  return {
    enabled: false,
    autoDraft: true,
    autoSend: false,
    ...(parsed && typeof parsed === 'object' ? parsed : {}),
  };
}

async function saveAutomationConfig(input = {}, userId = null) {
  const current = await getAutomationConfig();
  const next = {
    enabled: input.enabled === undefined ? current.enabled : Boolean(input.enabled),
    autoDraft: input.autoDraft === undefined ? current.autoDraft : Boolean(input.autoDraft),
    autoSend: input.autoSend === undefined ? current.autoSend : Boolean(input.autoSend),
    ownerUserId: current.ownerUserId || null,
  };
  if (userId) next.ownerUserId = Number(userId);
  const ok = await setSetting(CONFIG_KEY, next);
  return ok ? { success: true, config: next } : { success: false, message: 'Could not save automation settings.' };
}

async function resetScanBaseline() {
  await setSetting(LAST_UID_KEY, 0);
  return { success: true, message: 'Scan baseline reset - the next scan only processes mail arriving after it.' };
}

/**
 * Scan the inbox once. `force` runs it even when auto-scan is disabled
 * (used by the manual "Scan now" button).
 */
async function scanInboxForReplies({ force = false, userId = null } = {}) {
  if (currentScan) {
    if (!force) return { success: true, skipped: true, message: 'A scan is already running.' };
    // Manual click while a background scan runs: wait for it instead of failing.
    await currentScan.catch(() => {});
  }

  currentScan = _runScan(force, userId);
  try {
    return await currentScan;
  } finally {
    currentScan = null;
  }
}

async function _runScan(force, requestUserId = null) {
  try {
    const cfg = await getAutomationConfig();
    if (!cfg.enabled && !force) {
      return { success: true, skipped: true, message: 'Auto-scan is disabled.' };
    }
    // Mail settings are saved per user; resolve the mailbox owner from the
    // saved automation owner, the requesting (signed-in) user, or - for
    // background scans - the only loaded user. Persist it so later scans
    // (and restarts) keep using the same mailbox.
    const onlyLoadedUserId = typeof getOnlyLoadedUserId === 'function' ? getOnlyLoadedUserId() : null;
    const ownerId = cfg.ownerUserId || requestUserId || onlyLoadedUserId || null;
    if (ownerId && !cfg.ownerUserId) {
      await saveAutomationConfig({}, ownerId);
      cfg.ownerUserId = ownerId;
    }
    if (!isImapConfigured(ownerId)) {
      return { success: false, message: 'IMAP is not configured - add your inbox settings first.' };
    }

    // Envelope-only listing: fast, no message bodies downloaded.
    const metas = await fetchImapMetadata(10, ownerId);
    const maxUid = metas.reduce((max, m) => Math.max(max, Number(m.id) || 0), 0);
    const lastUid = Number((await getSetting(LAST_UID_KEY)) || 0);

    // First run: remember the newest UID so old mail is not answered.
    if (!lastUid) {
      await setSetting(LAST_UID_KEY, maxUid);
      return {
        success: true,
        baseline: true,
        newCount: 0,
        drafted: 0,
        message: 'Baseline saved - new mail arriving from now will be processed.',
      };
    }

    const fresh = metas
      .filter((m) => (Number(m.id) || 0) > lastUid)
      .sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));

    if (maxUid > lastUid) await setSetting(LAST_UID_KEY, maxUid);

    if (!cfg.autoDraft && !cfg.autoSend) {
      return { success: true, newCount: fresh.length, drafted: 0, message: 'Only scanning (auto-draft is off).' };
    }

    const ownAddress = String(deps.getOwnAddress(ownerId) || '').toLowerCase();
    const ownDomain = ownAddress.includes('@') ? ownAddress.split('@').pop() : 'sapcon.in';
    const profile = deps.getProfile();
    const agent = new MailAgent();
    const drafted = [];
    let ignored = 0;

    for (const meta of fresh) {
      const fromEmail = String(meta.from_email || '').trim();
      if (!fromEmail) continue;
      // Never answer our own sent mail (it also lands in the inbox).
      if (ownAddress && fromEmail.toLowerCase() === ownAddress) continue;
      // Skip machine senders (no-reply, newsletters, bounces).
      const localPart = fromEmail.toLowerCase().split('@')[0];
      if (/^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|notifications?|newsletter|bounce)/i.test(localPart)) continue;
      if (meta.message_id && (await findReplyByMessageId(meta.message_id))) continue;

      // Full message is downloaded only for genuinely new mail.
      const mail = await fetchImapEmailByUid(meta.id, ownerId);
      if (!mail) continue;

      const fromDomain = fromEmail.toLowerCase().split('@').pop();
      const isInternal = fromDomain === ownDomain || fromDomain.endsWith('.' + ownDomain);
      const ccList = String(mail.cc || '').toLowerCase();
      const toList = String(mail.to || '').toLowerCase();
      const isCc = Boolean(ownAddress) && ccList.includes(ownAddress) && !toList.includes(ownAddress);

      // Internal mail: reply only when it asks us something.
      // CC mail: reply only when it actually needs us. External: always draft.
      const decision = await agent.decideReplyNeed(mail, profile, { ownAddress, isInternal, isCc });
      if (!decision.should_reply) {
        ignored++;
        continue;
      }

      const reply = await agent.generateReplyEmail(mail, profile);
      const cleanReplyBody = htmlToEditableText(reply.reply_body || '');
      const id = await insertReplyDraft({
        inbox_uid: String(mail.id || ''),
        message_id: mail.message_id || '',
        from_name: mail.from_name || '',
        from_email: fromEmail,
        subject: mail.subject || '',
        incoming_body: mail.body || '',
        reply_subject: reply.reply_subject || `Re: ${mail.subject || ''}`,
        reply_body: cleanReplyBody,
        status: 'Pending Approval',
      });
      drafted.push({ id, to: fromEmail, subject: reply.reply_subject });

      if (cfg.autoSend && deps.sendReply && id) {
        const sigSettings = await getSignatureSettings(profile);
        const formattedHtml = formatReplyEmailHtml(cleanReplyBody, sigSettings);
        const sendRes = await deps.sendReply({
          toEmail: fromEmail,
          subject: reply.reply_subject,
          body: formattedHtml,
          inReplyTo: mail.message_id || null,
          userId: ownerId,
        });
        if (sendRes && sendRes.ok) await setReplyStatus(id, 'Sent');
      }
    }

    return {
      success: true,
      newCount: fresh.length,
      drafted: drafted.length,
      ignored,
      replies: drafted,
      message: `${fresh.length} new mail(s), ${drafted.length} reply draft(s) created${ignored ? `, ${ignored} ignored` : ''}.`,
    };
  } catch (err) {
    console.error('scanInboxForReplies error:', err.message);
    return { success: false, message: err.message };
  }
}

function isScanRunning() {
  return Boolean(currentScan);
}

/** Start the 10-second background scanner (idempotent). */
function startReplyAutomation(dependencies = {}) {
  deps = { ...deps, ...dependencies };
  if (timer) return;
  timer = setInterval(() => {
    scanInboxForReplies().catch((err) => console.warn('Auto-scan error:', err.message));
  }, SCAN_INTERVAL_MS);
  if (timer.unref) timer.unref();
}

function stopReplyAutomation() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Pause inbox automation when the user signs out (resumed on next sign-in). */
async function pauseForLogout() {
  const cfg = await getAutomationConfig();
  if (!cfg.enabled) return { paused: false };
  await setSetting(CONFIG_KEY, { ...cfg, enabled: false, pausedForLogout: true });
  return { paused: true };
}

async function resumeAfterLogin() {
  const cfg = await getAutomationConfig();
  if (!cfg.pausedForLogout) return { resumed: false };
  await setSetting(CONFIG_KEY, { ...cfg, enabled: true, pausedForLogout: false });
  return { resumed: true };
}

module.exports = {
  SCAN_INTERVAL_MS,
  getAutomationConfig,
  saveAutomationConfig,
  resetScanBaseline,
  scanInboxForReplies,
  isScanRunning,
  startReplyAutomation,
  stopReplyAutomation,
  pauseForLogout,
  resumeAfterLogin,
};
