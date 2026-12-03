const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  proto
} = require('@whiskeysockets/baileys');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const storage = require('./storage');
const visionAudit = require('./vision-audit');
const { parseOrder, parsePart1, parsePart2, isOrderPart1, isOrderPart2 } = require('./parser');
const { parseTransfer, isTransferMessage, parseStructuredTransfer, parseUnifiedTransfer } = require('./transfers-parser');

function extractTimestampSec(ts) {
  if (!ts) return 0;
  if (typeof ts === 'number') return ts;
  if (typeof ts === 'bigint') return Number(ts);
  if (typeof ts.toNumber === 'function') return ts.toNumber();
  if (typeof ts === 'object' && typeof ts.low === 'number') {
    return (ts.high ? ts.high * 4294967296 : 0) + (ts.low >>> 0);
  }
  const n = Number(ts);
  return isNaN(n) ? 0 : n;
}

class WhatsAppManager {
  constructor() {
    this.sock = null;
    this.status = 'DISCONNECTED'; // DISCONNECTED, QR_READY, CONNECTING, CONNECTED
    this.qrDataUrl = null;
    this.qrRaw = null;
    this.userProfile = null;
    this.groups = [];
    this.isInitializing = false;
    this.pairingCode = null;
    this.groupNameCache = {};
    this.pendingBareMedia = {};
    this.recentGroupMedia = {};
    this.pendingOrders = {};
    this.pendingOrdersById = {};
    this.customHistoryCutoffMs = null;
    this.lastAutoCatchupAt = 0;
    this.lastGapBackfillByGroup = {};
    this.authDir = path.join(__dirname, 'data', 'baileys_auth');
  }

  isRelevantBusinessGroup(jid, groupName = '') {
    if (!jid || !jid.endsWith('@g.us')) return false;
    const config = storage.getConfig();
    if (config.ordersGroupId && jid === config.ordersGroupId) return true;
    if (config.transfersGroupId && jid === config.transfersGroupId) return true;
    if (config.factoryTransfersGroupId && jid === config.factoryTransfersGroupId) return true;
    if (!groupName) {
      groupName = this.groupNameCache[jid] || (storage.getGroups().find(g => g.id === jid)?.name || '');
    }
    if (!groupName) return false;
    if (groupName === (config.ordersGroupName || 'طلبيات وسط الدلتا')) return true;
    if (groupName === (config.transfersGroupName || 'تحويلات وسط الدلتا')) return true;
    if (groupName.includes('تحويل فودافون') && !groupName.includes('مرتجع')) return true;
    return false;
  }

  async init() {
    if (this.isInitializing) return;
    this.isInitializing = true;
    this.status = 'CONNECTING';
    console.log('⚡ Initializing WhatsApp Baileys Engine...');

    try {
      if (!fs.existsSync(this.authDir)) {
        fs.mkdirSync(this.authDir, { recursive: true });
      }

      const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
      let version;
      try {
        const v = await fetchLatestBaileysVersion();
        version = v.version;
      } catch (e) {
        version = [2, 3000, 1043857760];
      }

      this.sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: ['Al Haramain ERP', 'Chrome', '130.0.0'],
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
      });

      this.sock.ev.on('creds.update', saveCreds);

      this.sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          console.log('\n--- SCAN THIS QR CODE IN WHATSAPP BUSINESS ---');
          this.qrRaw = qr;
          this.status = 'QR_READY';
          qrcodeTerminal.generate(qr, { small: true });

          try {
            this.qrDataUrl = await QRCode.toDataURL(qr);
          } catch (e) {
            console.error('Error generating QR data URL:', e);
          }
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
          console.log(`🔌 WhatsApp connection closed. StatusCode: ${statusCode}. Reconnecting: ${shouldReconnect}`);

          this.status = 'DISCONNECTED';
          this.userProfile = null;
          this.qrDataUrl = null;
          this.isInitializing = false;

          if (shouldReconnect) {
            setTimeout(() => this.init(), 3000);
          } else {
            console.log('⚠️ Device logged out. Resetting auth state for fresh login...');
            try {
              fs.rmSync(this.authDir, { recursive: true, force: true });
            } catch (e) {}
            setTimeout(() => this.init(), 2000);
          }
        } else if (connection === 'open') {
          console.log('🚀 WhatsApp Client is READY and CONNECTED (Baileys)!');
          this.status = 'CONNECTED';
          this.qrDataUrl = null;
          this.pairingCode = null;
          this.userProfile = this.sock.user || {};
          this.isInitializing = false;
          setTimeout(async () => {
            await this.refreshChats();
            if (Date.now() - this.lastAutoCatchupAt > 5 * 60 * 1000) {
              this.lastAutoCatchupAt = Date.now();
              this.triggerSilentCatchupSync().catch(err => console.warn('Auto catch-up notice:', err.message));
            }
          }, 4000);
        }
      });

      // Incoming Messages (Live)
      this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (!messages || !Array.isArray(messages)) return;
        const sorted = [...messages].sort((a, b) => extractTimestampSec(a.messageTimestamp) - extractTimestampSec(b.messageTimestamp));
        for (const msg of sorted) {
          try {
            await this.handleBaileysMessage(msg, type !== 'notify');
          } catch (err) {
            console.error('Error handling message:', err);
          }
        }
        this.flushStaleHistoryPendingOrders();
      });

      // Historical Messages Sync from WhatsApp Phone
      this.sock.ev.on('messaging-history.set', async ({ chats, contacts, messages, isLatest, progress, syncType }) => {
        if (!messages || !Array.isArray(messages)) return;
        const defaultCutoffMs = Date.now() - 4 * 24 * 60 * 60 * 1000; // Last 4 days by default
        const minCutoffMs = this.customHistoryCutoffMs || defaultCutoffMs;

        const bizMsgs = messages.filter(msg => this.isRelevantBusinessGroup(msg.key?.remoteJid || ''));
        const relevantOnly = bizMsgs
          .filter(msg => {
            const ts = extractTimestampSec(msg.messageTimestamp) * 1000;
            return ts >= minCutoffMs;
          })
          .sort((a, b) => extractTimestampSec(a.messageTimestamp) - extractTimestampSec(b.messageTimestamp));

        const sampleTs = bizMsgs.length > 0
          ? `${new Date(extractTimestampSec(bizMsgs[0].messageTimestamp) * 1000).toISOString()} .. ${new Date(extractTimestampSec(bizMsgs[bizMsgs.length - 1].messageTimestamp) * 1000).toISOString()}`
          : 'none';
        console.log(`📥 [HISTORY SYNC RECEIVED] ${messages.length} total (${bizMsgs.length} in target groups, range: ${sampleTs}), processing ${relevantOnly.length} since cutoff (Type: ${syncType})`);

        for (const msg of relevantOnly) {
          try {
            await this.handleBaileysMessage(msg, true);
          } catch (err) {
            console.error('History msg error:', err.message);
          }
        }
        this.flushStaleHistoryPendingOrders();
      });

    } catch (err) {
      console.error('Failed to initialize Baileys:', err);
      this.status = 'ERROR: ' + err.message;
    } finally {
      this.isInitializing = false;
    }
  }

  /**
   * Request pairing code for phone number instead of QR scan
   */
  async requestPairingCode(phoneNumber) {
    if (!this.sock) {
      throw new Error('واتساب غير مهيأ حالياً، برجاء الانتظار ثواني والمحاولة');
    }
    const cleanNumber = phoneNumber.replace(/[^0-9]/g, '');
    const code = await this.sock.requestPairingCode(cleanNumber);
    this.pairingCode = code;
    return code;
  }

  async refreshChats() {
    const cachedGroups = storage.getGroups();
    if (!this.sock || this.status !== 'CONNECTED') return cachedGroups;

    try {
      const participating = await this.sock.groupFetchAllParticipating();
      const fetched = Object.values(participating).map(g => ({
        id: g.id,
        name: g.subject || 'جروب بدون اسم',
        unreadCount: 0,
        timestamp: g.creation ? g.creation * 1000 : Date.now()
      }));

      if (fetched.length > 0) {
        for (const g of fetched) {
          this.groupNameCache[g.id] = g.name;
        }
        storage.saveMultipleGroups(fetched);
        this.groups = storage.getGroups();
        return this.groups;
      }
    } catch (e) {
      console.warn('Chats sync notice:', e.message);
    }

    return storage.getGroups();
  }

  async handleBaileysMessage(m, isHistory = false) {
    if (!m.message) return;
    const jid = m.key.remoteJid;
    const isGroup = jid.endsWith('@g.us');
    if (!isGroup) return; // Only process groups

    // Unwrap ephemeral / viewOnce / documentWithCaption / editedMessage containers if present
    let msgContent = m.message;
    if (msgContent?.ephemeralMessage) {
      msgContent = msgContent.ephemeralMessage.message;
    }
    if (msgContent?.viewOnceMessage) {
      msgContent = msgContent.viewOnceMessage.message;
    }
    if (msgContent?.viewOnceMessageV2) {
      msgContent = msgContent.viewOnceMessageV2.message;
    }
    if (msgContent?.documentWithCaptionMessage) {
      msgContent = msgContent.documentWithCaptionMessage.message;
    }
    if (msgContent?.editedMessage) {
      msgContent = msgContent.editedMessage.message;
    }

    // 1. Handle message edits
    const isEdit = msgContent?.protocolMessage && msgContent.protocolMessage.type === 14;
    if (isEdit) {
      const edited = msgContent.protocolMessage.editedMessage;
      const newBody = edited?.conversation || edited?.extendedTextMessage?.text || edited?.imageMessage?.caption || '';
      const targetId = msgContent.protocolMessage.key?.id;
      const sender = m.key.participant || jid;
      const editTs = extractTimestampSec(m.messageTimestamp) * 1000 || Date.now();
      const isEditCatchup = isHistory || ((Date.now() - editTs) > 120 * 1000);
      const editCtx = edited?.extendedTextMessage?.contextInfo;
      const editQuotedId = editCtx?.stanzaId || '';
      const editQuotedText = editCtx?.quotedMessage?.conversation || editCtx?.quotedMessage?.extendedTextMessage?.text || '';
      return this.handleMessageEdit(jid, targetId, newBody, sender, isEditCatchup, editTs, editQuotedId, editQuotedText);
    }

    // 1b. Handle message deletions (REVOKE: type === 0)
    const isRevoke = msgContent?.protocolMessage && msgContent.protocolMessage.type === 0;
    if (isRevoke) {
      const revokedId = msgContent.protocolMessage.key?.id;
      if (revokedId) {
        if (this.pendingOrdersById && this.pendingOrdersById[revokedId]) {
          clearTimeout(this.pendingOrdersById[revokedId].timer);
          const pSender = Object.keys(this.pendingOrders).find(k => this.pendingOrders[k]?.part1MessageId === revokedId);
          if (pSender) delete this.pendingOrders[pSender];
          delete this.pendingOrdersById[revokedId];
          console.log(`🗑️ [PENDING ORDER CANCELLED VIA DELETE] messageId=${revokedId}`);
        }
        const existingRevoked = storage.findOrderByMessageId(revokedId);
        if (existingRevoked && !existingRevoked.isComplete) {
          storage.deleteOrder(existingRevoked.id);
          console.log(`🗑️ [INCOMPLETE ORDER DELETED VIA WHATSAPP REVOKE] ${existingRevoked.id}`);
        }
      }
      return;
    }

    // 2. Ignore non-edit protocol messages (revocations/deletions, read receipts, reactions, polls)
    if (msgContent?.protocolMessage) {
      return;
    }
    if (msgContent?.reactionMessage || msgContent?.pollUpdateMessage) {
      return;
    }

    const rawBody = msgContent?.conversation ||
                    msgContent?.extendedTextMessage?.text ||
                    msgContent?.imageMessage?.caption ||
                    msgContent?.documentMessage?.caption ||
                    '';
    const body = rawBody.trim();

    const hasMedia = Boolean(msgContent?.imageMessage || msgContent?.documentMessage);
    const sender = m.key.participant || jid;
    const contactName = m.pushName || sender;
    const fromMe = Boolean(m.key.fromMe);

    let groupName = this.groupNameCache[jid] || '';
    if (!groupName) {
      const found = storage.getGroups().find(g => g.id === jid);
      if (found) groupName = found.name;
    }
    if (!groupName && !isHistory) {
      try {
        const meta = await this.sock.groupMetadata(jid);
        groupName = meta.subject || '';
        this.groupNameCache[jid] = groupName;
        storage.saveGroup({ id: jid, name: groupName });
      } catch (e) {
        groupName = 'جروب واتساب';
      }
    }

    // Ignore personal / unrelated WhatsApp groups immediately to prevent CPU & disk bloat
    if (!this.isRelevantBusinessGroup(jid, groupName)) {
      return;
    }

    const config = storage.getConfig();
    const isTransfersGroup = config.transfersGroupId
      ? (jid === config.transfersGroupId)
      : (groupName === (config.transfersGroupName || 'تحويلات وسط الدلتا'));

    // 3. Handle Bare Media (Image/PDF Receipt with no text) in Transfers Group with 2-Minute Grace Period
    if (isTransfersGroup && hasMedia && (!body || body.length < 3) && !fromMe && !isHistory) {
      if (this.getReceiptMediaInfo(msgContent)) {
        this.recentGroupMedia[sender] = {
          rawMsg: m,
          msgContent,
          msgId: m.key?.id || '',
          timestamp: Date.now()
        };
      }
      if (this.pendingBareMedia[sender]) {
        clearTimeout(this.pendingBareMedia[sender].timer);
      }

      console.log(`⏳ [BARE IMAGE RECEIVED] From ${contactName} in "${groupName}". Waiting 2 minutes for transfer details...`);

      const senderKey = sender;
      const targetJid = jid;
      const targetContactName = contactName;
      const targetGroupName = groupName;
      const bareRawMsg = m;
      const bareMsgContent = msgContent;
      const bareMsgId = m.key?.id || '';

      const timer = setTimeout(async () => {
        try {
          if (!this.pendingBareMedia[senderKey]) return;
          delete this.pendingBareMedia[senderKey];

          // Run Gemini Vision silently on bare image/PDF if configured
          if (this.getReceiptMediaInfo(bareMsgContent) && visionAudit.isConfigured()) {
            this.processReceiptVisionAudit(bareRawMsg, bareMsgContent, {
              msgId: bareMsgId,
              linkedRecordId: '',
              linkedRecordType: 'bare_image',
              senderName: targetContactName,
              captionHint: '',
              textData: {}
            }).catch(e => console.warn('Vision bare audit error:', e.message));
          }

          const cfg = storage.getConfig();
          if (cfg.enableBotReplies === false || cfg.enableTransfersProcessing === false) return;

          console.log(`⚠️ [BARE IMAGE TIMEOUT (2 MIN)] Sending reminder in "${targetGroupName}"`);

          const reminderText =
            `⚠️ *تنبيه: صورة بدون بيانات التحويل*\n` +
            `━━━━━━━━━━━━━━━━━\n` +
            `⏱️ تم إرسال صورة إيصال أعلاه منذ دقيقتين دون إرفاق بيانات التحويل حتى الآن.\n\n` +
            `📌 *يرجى إرسال بيانات التحويل طبقاً "للرسالة المثبتة 📌" بأعلى الجروب لاعتماد وتسجيل الحركة بالمنظومة.*`;

          if (this.sock) {
            await this.sock.sendMessage(targetJid, {
              text: reminderText
            });
          }
        } catch (err) {
          console.error('Error sending bare image reminder:', err);
        }
      }, 120000); // 2 minutes = 120,000 ms

      this.pendingBareMedia[senderKey] = {
        timer,
        contactName: targetContactName,
        timestamp: Date.now()
      };
      return;
    }

    // 4. Ignore empty messages, deleted messages, stickers, or raw media without text
    if (!body || body.length < 3) {
      return;
    }

    // If message has text and sender had a pending bare image timer in transfers group, clear it!
    if (isTransfersGroup && this.pendingBareMedia && this.pendingBareMedia[sender]) {
      console.log(`✅ [DETAILS RECEIVED AFTER BARE IMAGE] From ${contactName}. Cleared 2-minute reminder timer.`);
      clearTimeout(this.pendingBareMedia[sender].timer);
      delete this.pendingBareMedia[sender];
    }

    console.log(`📩 [MESSAGE IN "${groupName}"] ${contactName}: "${body.slice(0, 70)}"`);

    const msgId = m.key?.id || '';
    if (msgId && storage.isDeletedMessageId(msgId)) {
      return;
    }
    const rawSec = extractTimestampSec(m.messageTimestamp);
    const msgTimestamp = rawSec > 0 ? rawSec * 1000 : Date.now();
    const msgDateObj = new Date(msgTimestamp);
    const isCatchup = isHistory || ((Date.now() - msgTimestamp) > 120 * 1000);

    // Working Hours Auto-Schedule Check (Africa/Cairo):
    // NEVER discard business orders/transfers outside working hours! Only silence auto-replies.
    const outsideWorkingHours = (config.enableSchedule !== false) && !this.isWithinWorkingHours(config, msgDateObj);
    if (outsideWorkingHours && !isHistory) {
      console.log(`🌙 [OUTSIDE WORKING HOURS - SILENT RECORD] Recording silently in "${groupName}" from ${contactName}`);
    }

    const dateParts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(msgDateObj);
    const getDp = t => dateParts.find(p => p.type === t)?.value || '';
    const messageDate = `${getDp('day')}/${getDp('month')}/${getDp('year')}`;
    const messageTime = msgDateObj.toLocaleTimeString('en-US', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });

    // Smart Gap-Backfill Hook: If a live message arrives after a >20m gap, automatically pull the 150 messages before it silently!
    if (!isHistory && msgId && this.sock && this.status === 'CONNECTED' && typeof this.sock.fetchMessageHistory === 'function') {
      const prevLatest = storage.getLatestMessageForGroup(jid);
      const prevTs = prevLatest ? new Date(prevLatest.timestamp || 0).getTime() : 0;
      const lastBackfill = this.lastGapBackfillByGroup[jid] || 0;
      if ((Date.now() - lastBackfill > 10 * 60 * 1000) && (!prevTs || (msgTimestamp - prevTs) > 20 * 60 * 1000)) {
        this.lastGapBackfillByGroup[jid] = Date.now();
        console.log(`🔄 [AUTO GAP BACKFILL] Gap detected in "${groupName}" (prev: ${prevLatest?.timestamp || 'none'}). Fetching 150 prior messages silently...`);
        this.sock.fetchMessageHistory(
          150,
          { remoteJid: jid, fromMe, id: msgId },
          msgTimestamp
        ).catch(err => console.warn('Auto gap backfill notice:', err.message));
      }
    }

    // Save raw message to common log
    storage.saveMessage({
      id: m.key.id || Date.now().toString(),
      timestamp: msgDateObj.toISOString(),
      sender,
      senderName: contactName,
      fromMe,
      groupName,
      groupId: jid,
      body,
      hasMedia
    });

    const reply = async (text) => {
      try {
        console.log(`💬 [SENDING REPLY] to ${contactName} in ${groupName}...`);
        await this.sock.sendMessage(jid, { text }, { quoted: m });
      } catch (e) {
        try {
          await this.sock.sendMessage(jid, { text });
        } catch (err) {
          console.warn('Could not reply to WhatsApp message:', err.message);
        }
      }
    };

    if (isCatchup) {
      console.log(`📥 [SILENT CATCH-UP] Processing missed message (${messageDate} ${messageTime}) silently without WhatsApp reply.`);
    }
    const enableReplies = (config.enableBotReplies !== false) && !isCatchup && !outsideWorkingHours;
    const enableOrdersReplies = (config.enableOrdersBotReplies !== false) && enableReplies;
    const enableTransfersReplies = (config.enableTransfersBotReplies !== false) && enableReplies;

    // ----------------------------------------------------
    // ROUTE 1: ORDERS GROUP (طلبيات وسط الدلتا)
    // ----------------------------------------------------
    const isOrdersGroup = config.ordersGroupId
      ? (jid === config.ordersGroupId)
      : (groupName === (config.ordersGroupName || 'طلبيات وسط الدلتا'));

    if (isOrdersGroup) {
      if (config.enableOrdersProcessing === false) {
        console.log(`⏸️ [ORDERS PROCESSING DISABLED BY ADMIN] Ignored message from ${contactName}`);
        return;
      }
      if (isHistory && msgId) {
        const existingOrd = storage.findOrderByMessageId(msgId);
        if (existingOrd && existingOrd.isComplete) return;
      }

      // 1. Prevent bot loops
      const isOrdersBotNotice = (
        body.startsWith('✅ *تم اعتماد الطلبية') ||
        body.startsWith('✏️ *تم تحديث') ||
        body.startsWith('🚫 *تم إلغاء') ||
        body.startsWith('💡 *تم رصد أصناف') ||
        body.includes('كود الطلب:')
      );
      if (isOrdersBotNotice) return;

      // 2. Handle Quick Edits (تعديل التحصيل 4500 / تعديل الهاتف / إلغاء الطلب)
      const mAmount = body.match(/^(?:تعديل|تغيير|تحديث)\s*(?:التحصيل|المبلغ|المطلوب)?\s*[:/]?\s*(\d+(?:\.\d+)?)/);
      const mPhone = body.match(/^(?:تعديل|تغيير|تحديث)\s*(?:الهاتف|التليفون|الموبايل|الرقم)\s*[:/]?\s*(01[0125]\d{8})/);
      const mCancel = /^(?:إلغاء|الغاء)\s*(?:الطلب|الطلبية|الاوردر)?/i.test(body.trim());

      if (mAmount || mPhone || mCancel) {
        const quotedText = msgContent?.extendedTextMessage?.contextInfo?.quotedMessage?.conversation ||
                           msgContent?.extendedTextMessage?.contextInfo?.quotedMessage?.extendedTextMessage?.text || '';
        const targetOrder = this.findTargetOrderForEdit(sender, quotedText);

        if (targetOrder) {
          if (mAmount) {
            const newAmt = parseFloat(mAmount[1]);
            storage.updateOrder(targetOrder.id, { collectionAmount: newAmt, isEdited: true, editedAt: new Date().toISOString() });
            console.log(`✏️ [ORDER EDITED - AMOUNT] ${targetOrder.id} -> ${newAmt} EGP by ${contactName}`);
            if (enableOrdersReplies) {
              await reply(
                `✏️ *تم تحديث مبلغ التحصيل بنجاح*\n` +
                `━━━━━━━━━━━━━━━━━\n` +
                `📌 *كود الطلب:* ${targetOrder.id}\n` +
                `👤 *العميل:* ${targetOrder.customerName}\n` +
                `💰 *التحصيل الجديد:* ${newAmt.toLocaleString('ar-EG')} ج.م\n` +
                `━━━━━━━━━━━━━━━━━\n` +
                `🚚 *تم التحديث في السيستم فوراً*`
              );
            }
            return;
          }

          if (mPhone) {
            const newPhone = mPhone[1];
            storage.updateOrder(targetOrder.id, { phone: newPhone, isEdited: true, editedAt: new Date().toISOString() });
            console.log(`✏️ [ORDER EDITED - PHONE] ${targetOrder.id} -> ${newPhone} by ${contactName}`);
            if (enableOrdersReplies) {
              await reply(
                `✏️ *تم تحديث رقم الهاتف بنجاح*\n` +
                `━━━━━━━━━━━━━━━━━\n` +
                `📌 *كود الطلب:* ${targetOrder.id}\n` +
                `👤 *العميل:* ${targetOrder.customerName}\n` +
                `📞 *الهاتف الجديد:* ${newPhone}\n` +
                `━━━━━━━━━━━━━━━━━\n` +
                `🚚 *تم التحديث في السيستم فوراً*`
              );
            }
            return;
          }

          if (mCancel) {
            storage.updateOrder(targetOrder.id, { status: 'ملغي', isEdited: true, editedAt: new Date().toISOString() });
            console.log(`🚫 [ORDER CANCELLED] ${targetOrder.id} by ${contactName}`);
            if (enableOrdersReplies) {
              await reply(
                `🚫 *تم إلغاء الطلبية*\n` +
                `━━━━━━━━━━━━━━━━━\n` +
                `📌 *كود الطلب:* ${targetOrder.id}\n` +
                `👤 *العميل:* ${targetOrder.customerName}\n` +
                `⚠️ *الحالة:* ملغي بناءً على طلب الموظف`
              );
            }
            return;
          }
        }
      }

      // 3. Process Normal Order (pass quoted message info for exact Part 1 <-> Part 2 pairing)
      const orderCtx = msgContent?.extendedTextMessage?.contextInfo;
      const orderQuotedStanzaId = orderCtx?.stanzaId || '';
      const orderQuotedText = orderCtx?.quotedMessage?.conversation ||
                              orderCtx?.quotedMessage?.extendedTextMessage?.text || '';
      console.log(`📦 [ORDERS GROUP] ${contactName}: ${body.slice(0, 70)}...`);
      await this.processOrderParsing(body, sender, contactName, groupName, messageDate, messageTime, msgDateObj.toISOString(), jid, reply, enableOrdersReplies, msgId, orderQuotedStanzaId, orderQuotedText, isHistory);
      return;
    }

    // ----------------------------------------------------
    // ROUTE 2: TRANSFERS GROUP (تحويلات وسط الدلتا) - STRICT MODE
    // ----------------------------------------------------
    if (isTransfersGroup) {
      if (config.enableTransfersProcessing === false) {
        console.log(`⏸️ [TRANSFERS PROCESSING DISABLED BY ADMIN] Ignored message from ${contactName}`);
        return;
      }
      if (msgId && (storage.findTransferByMessageId(msgId) || storage.findOutflowByMessageId(msgId))) {
        return;
      }
      // 1. NEVER reply to bot automated notices (prevent loops)
      const isBotNotice = body.startsWith('✅') || body.startsWith('⚠️') || body.startsWith('[نظام') || body.includes('كود الحركة:') || body.includes('كود التحويل:') || body.includes('تم تسجيل التحويل') || body.includes('تم تسجيل المنصرف');
      if (isBotNotice) return;

      // 2. Strict Mode: Process with parseUnifiedTransfer
      const parsed = parseUnifiedTransfer(body);
      if (!parsed.isValid && isHistory && parsed.amount > 0 && (parsed.customerName || parsed.isOutflow)) {
        parsed.isValid = true;
        parsed.purpose = parsed.purpose || 'مزامنة صامتة';
        parsed.statement = parsed.statement || 'مزامنة صامتة';
        parsed.needsReview = true;
      }

      if (parsed.isValid) {
        if (parsed.isOutflow) {
          // STRICT GUARD: Discard 0 or invalid amounts
          if (!parsed.amount || isNaN(parsed.amount) || parsed.amount <= 0) {
            console.log(`⚠️ [STRICT OUTFLOW IGNORED] Invalid amount: ${parsed.amount}`);
            return;
          }

          // STRICT GUARD: Discard duplicate outflows within 20 minutes ONLY for the same amount AND same beneficiary
          const existingOutflows = storage.getOutflows();
          const newBen = (parsed.beneficiary || '').trim().toLowerCase();
          const isDuplicate = existingOutflows.some(o => {
            if (Math.abs(Number(o.amount) - Number(parsed.amount)) > 0.01) return false;
            const oBen = (o.beneficiary || '').trim().toLowerCase();
            if (newBen && oBen && newBen !== oBen) return false;
            const oTime = new Date(o.timestamp || o.createdAt || 0).getTime();
            const mTime = msgDateObj.getTime();
            return Math.abs(mTime - oTime) <= 20 * 60 * 1000;
          });
          if (isDuplicate) {
            console.log(`⚠️ [DUPLICATE STRICT OUTFLOW IGNORED] Outflow of ${parsed.amount} EGP already registered within 20 minutes.`);
            return;
          }

          let finalChannel = parsed.channel || parsed.method;
          const sCheck = ((contactName || '') + ' ' + (sender || '') + ' ' + (parsed.statement || '') + ' ' + body).toLowerCase();
          if (sCheck.includes('aboelezz') || sCheck.includes('ابوالعز') || sCheck.includes('أبو العز') || sCheck.includes('01099009123')) {
            finalChannel = 'أ/ محمد أبو العز';
          } else if (sCheck.includes('adel') || sCheck.includes('عادل') || sCheck.includes('01007700721') || sCheck.includes('01019800238')) {
            finalChannel = 'أ/ محمد عادل';
          }

          const finalType = finalChannel.includes('أبو العز')
            ? 'تحويل للمصنع من أ/ محمد أبو العز'
            : (finalChannel.includes('عادل')
              ? 'تحويل للمصنع من أ/ محمد عادل'
              : (/اكرام|إكرام/i.test(parsed.statement || body)
                ? 'إكرامية سائق / مندوب'
                : (/مرتجع/i.test(parsed.statement || body)
                  ? 'حق مرتجع عميل'
                  : (/نقدي\s*المكتب/i.test(parsed.statement || body)
                    ? 'سحب كاش لخزينة المكتب (نقدي المكتب)'
                    : ((parsed.beneficiary || '').includes('مصنع') ? 'تحويل فودافون كاش للمصنع' : `صادر (${parsed.method})`)))));

          const saved = storage.saveOutflow({
            timestamp: msgDateObj.toISOString(),
            date: messageDate,
            time: messageTime,
            type: finalType,
            beneficiary: parsed.beneficiary || 'المصنع',
            amount: parsed.amount,
            channel: finalChannel,
            methodKey: parsed.methodKey,
            method: parsed.method,
            sender: contactName || sender,
            whatsappMsgId: msgId,
            hasReceipt: hasMedia,
            notes: parsed.statement || body
          });
          console.log(`✅ [STRICT OUTFLOW SAVED] ${saved.id} - ${saved.amount} EGP [${saved.channel}] (${saved.beneficiary})`);
          if (!isHistory && visionAudit.isConfigured()) {
            const mediaSource = this.getReceiptMediaInfo(msgContent)
              ? { rawMsg: m, msgContent, msgId }
              : (this.recentGroupMedia[sender] && (Date.now() - this.recentGroupMedia[sender].timestamp) <= 5 * 60 * 1000 ? this.recentGroupMedia[sender] : null);
            if (mediaSource) {
              delete this.recentGroupMedia[sender];
              this.processReceiptVisionAudit(mediaSource.rawMsg, mediaSource.msgContent, {
                msgId: mediaSource.msgId || msgId,
                linkedRecordId: saved.id,
                linkedRecordType: 'outflow',
                senderName: contactName,
                date: messageDate,
                time: messageTime,
                captionHint: body,
                textData: { amount: saved.amount, method: saved.method, channel: saved.channel, recipient: saved.beneficiary }
              }).catch(e => console.warn('Vision outflow audit error:', e.message));
            }
          }
          if (enableReplies) {
            let cleanMethod = (parsed.method || saved.method || 'فودافون كاش');
            if (cleanMethod.includes('انستا') || saved.id.includes('-IP-')) cleanMethod = 'إنستاباي';
            else if (cleanMethod.includes('بنك') || saved.id.includes('-BNK-')) cleanMethod = 'تحويل بنكي';
            else if (cleanMethod.includes('نقد') || saved.id.includes('-CSH-')) cleanMethod = 'نقدي';
            else if (cleanMethod.includes('فودافون') || cleanMethod.includes('كاش')) cleanMethod = 'فودافون كاش';

            await reply(
              `✅ *تم تسجيل المنصرف بنجاح*\n` +
              `━━━━━━━━━━━━━━━━━\n` +
              `📌 *الكود:* ${saved.id}\n` +
              `📤 *المستفيد:* ${saved.beneficiary}\n` +
              `💰 *المبلغ:* ${saved.amount.toLocaleString('ar-EG')} ج.م\n` +
              `💳 *طريقة الصرف:* ${cleanMethod}\n` +
              `📋 *البيان:* ${saved.notes || '-'}`
            );
          }
          return;
        } else {
          // Inflow / Transfer
          const saved = storage.saveTransfer({
            ...parsed,
            sender,
            senderName: contactName,
            groupName,
            groupId: jid,
            messageTimestamp: msgDateObj.toISOString(),
            messageDate,
            messageTime,
            whatsappMsgId: msgId,
            hasMedia,
            status: 'معتمد'
          });
          console.log(`✅ [STRICT TRANSFER SAVED] ${saved.id} - ${saved.amount} EGP (${saved.recipient})`);
          if (!isHistory && visionAudit.isConfigured()) {
            const mediaSource = this.getReceiptMediaInfo(msgContent)
              ? { rawMsg: m, msgContent, msgId }
              : (this.recentGroupMedia[sender] && (Date.now() - this.recentGroupMedia[sender].timestamp) <= 5 * 60 * 1000 ? this.recentGroupMedia[sender] : null);
            if (mediaSource) {
              delete this.recentGroupMedia[sender];
              this.processReceiptVisionAudit(mediaSource.rawMsg, mediaSource.msgContent, {
                msgId: mediaSource.msgId || msgId,
                linkedRecordId: saved.id,
                linkedRecordType: 'transfer',
                senderName: contactName,
                date: messageDate,
                time: messageTime,
                captionHint: body,
                textData: { amount: saved.amount, method: saved.method, recipient: saved.recipient, customerName: saved.customerName }
              }).catch(e => console.warn('Vision transfer audit error:', e.message));
            }
          }
          if (enableTransfersReplies) {
            let cleanMethod = (parsed.method || saved.method || 'فودافون كاش');
            if (cleanMethod.includes('انستا') || saved.id.includes('-IP-')) cleanMethod = 'إنستاباي';
            else if (cleanMethod.includes('بنك') || saved.id.includes('-BNK-')) cleanMethod = 'تحويل بنكي';
            else if (cleanMethod.includes('نقد') || saved.id.includes('-CSH-')) cleanMethod = 'نقدي';
            else if (cleanMethod.includes('فودافون') || cleanMethod.includes('كاش')) cleanMethod = 'فودافون كاش';
            else if (cleanMethod.includes('بنك')) cleanMethod = 'تحويل بنكي';

            let cleanRecipient = saved.recipient || 'محفظة المكتب';
            if (cleanRecipient.includes('2') || parsed.methodKey === 'فودافون2') cleanRecipient = 'فودافون 2';
            else if (cleanRecipient.includes('1') || parsed.methodKey === 'فودافون1') cleanRecipient = 'فودافون 1';
            else if (cleanRecipient.includes('المكتب')) cleanRecipient = 'محفظة المكتب';
            else if (cleanRecipient.includes('عادل')) cleanRecipient = 'أ/ محمد عادل';
            else if (cleanRecipient.includes('ابو العز') || cleanRecipient.includes('أبو العز')) cleanRecipient = 'أ/ محمد أبو العز';
            else if (cleanRecipient.includes('المصنع')) cleanRecipient = 'المصنع';

            await reply(
              `✅ *تم تسجيل التحويل بنجاح*\n` +
              `━━━━━━━━━━━━━━━━━\n` +
              `📌 *الكود:* ${saved.id}\n` +
              `👤 *الراسل:* ${saved.customerName}\n` +
              `💰 *المبلغ:* ${saved.amount.toLocaleString('ar-EG')} ج.م\n` +
              `💳 *طريقة الدفع:* ${cleanMethod}\n` +
              `🏦 *المستلم:* ${cleanRecipient}\n` +
              `📋 *البيان:* ${saved.purpose || '-'}`
            );
          }
          return;
        }
      } else {
        if (isHistory) {
          // Quietly fallback to legacy transfer parser for historical messages (ignore factory outflow texts & unified headers)
          if (/^(?:وارد|صادر)\b/i.test(body.trim())) return;
          if (/(?:مبلغ\s*التحويل|تحويل\s*مبلغ|اجمال[يى]\s*التحويل|إلى\s*المصنع|الى\s*المصنع)/i.test(body)) return;
          if (/^\d+\s*[\r\n]+\s*(?:المصنع|مصنع)\s*$/i.test(body.trim())) {
            this.processOutflowParsing(body, sender, contactName, groupName, messageDate, messageTime, msgDateObj.toISOString(), jid, hasMedia, msgId);
            return;
          }
          const leg = parseTransfer(body);
          if (leg.customerName && !/^\d+$/.test(leg.customerName.trim()) && !/^(?:المصنع|مصنع)$/i.test(leg.customerName.trim()) && leg.amount) {
            const saved = storage.saveTransfer({
              ...leg,
              sender,
              senderName: contactName,
              groupName,
              groupId: jid,
              messageTimestamp: msgDateObj.toISOString(),
              messageDate,
              messageTime,
              whatsappMsgId: msgId,
              hasMedia,
              status: 'معتمد'
            });
            console.log(`📥 [HISTORICAL TRANSFER SAVED] ${saved.id} - ${saved.customerName} (${saved.amount} EGP)`);
          }
          return;
        }

        // Validation Failed: Rejection notice directed to pinned instructions
        console.log(`⚠️ [STRICT MODE REJECTION] ${contactName}: Errors: ${parsed.errors.join(' | ')}`);
        if (enableTransfersReplies) {
          const errorsList = parsed.errors.map(err => `• ${err}`).join('\n');
          await reply(
            `⚠️ *تنبيه: لم يتم تسجيل التحويل*\n` +
            `━━━━━━━━━━━━━━━━━\n` +
            `❌ *سبب الرفض:*\n` +
            `${errorsList}\n\n` +
            `📌 *يرجى مراجعة "الرسالة المثبتة 📌" بأعلى الجروب لمعرفة النموذج المعتمد وإعادة الإرسال.*`
          );
        }
        return;
      }
    }

    // ----------------------------------------------------
    // ROUTE 3: FACTORY TRANSFERS (تحويل فودافون من وسط الدلتا للمصنع)
    // ----------------------------------------------------
    const isFactoryGroup = (
      jid === config.factoryTransfersGroupId ||
      (groupName.includes('تحويل فودافون') && !groupName.includes('مرتجع'))
    );

    if (isFactoryGroup) {
      if (config.enableOutflowsProcessing === false) {
        console.log(`⏸️ [OUTFLOWS PROCESSING DISABLED BY ADMIN] Ignored message from ${contactName}`);
        return;
      }
      if (msgId && storage.findOutflowByMessageId(msgId)) return;
      if (isHistory) {
        const fourDaysAgo = Date.now() - 4 * 24 * 60 * 60 * 1000;
        const cut = this.customHistoryCutoffMs || fourDaysAgo;
        if (msgTimestamp < cut) return;
      }
      console.log(`🏭 [FACTORY OUTFLOW] ${contactName}: ${body.slice(0, 70)}...`);
      this.processOutflowParsing(body, sender, contactName, groupName, messageDate, messageTime, msgDateObj.toISOString(), jid, hasMedia, msgId);
      return;
    }
  }

  // ==========================================
  // OUTFLOWS PROCESSING
  // ==========================================
  processOutflowParsing(text, sender, senderName, groupName, messageDate = '', messageTime = '', messageTimestamp = '', groupId = '', hasMedia = false, msgId = '') {
    // STRICT GUARD 0: Never parse return permits ("إذن مرتجع") or unrelated non-financial chat
    if (/إذن\s*مرتجع|اذن\s*مرتجع|إذن\s*معالجه|اذن\s*معالجه/i.test(text)) {
      console.log(`⚠️ [OUTFLOW IGNORED] Return permit ignored from ${senderName}: "${text.slice(0, 40)}"`);
      return null;
    }

    let amount = 0;
    const numMatch = text.match(/\d+/);
    if (numMatch) {
      amount = parseFloat(numMatch[0]);
    }

    // STRICT GUARD 1: Discard 0 or non-numeric amounts (e.g. chat messages like "عايز صوره باينه بس يمدير")
    if (!amount || isNaN(amount) || amount <= 0) {
      console.log(`⚠️ [OUTFLOW IGNORED] No valid numeric amount in message from ${senderName}: "${text.slice(0, 50)}"`);
      return null;
    }

    const isTip = /اكرامي|إكرامي/i.test(text);
    const isCash = /نقدي المكتب/i.test(text);

    // STRICT GUARD 1B: Factory transfers cannot be tiny numbers (< 50 EGP) like bag counts or dates
    if (!isTip && !isCash && amount < 50) {
      console.log(`⚠️ [OUTFLOW IGNORED] Amount too small (${amount} EGP) for factory transfer from ${senderName}: "${text.slice(0, 40)}"`);
      return null;
    }

    // STRICT GUARD 2: Discard duplicate outflows within 20 minutes for same amount
    const outflows = storage.getOutflows();
    const isDuplicate = outflows.some(o => {
      if (Math.abs(Number(o.amount) - amount) > 0.01) return false;
      const oTime = new Date(o.timestamp || o.createdAt || 0).getTime();
      const mTime = messageTimestamp ? new Date(messageTimestamp).getTime() : Date.now();
      return Math.abs(mTime - oTime) <= 20 * 60 * 1000;
    });
    if (isDuplicate) {
      console.log(`⚠️ [DUPLICATE OUTFLOW IGNORED] Outflow of ${amount} EGP within 20 minutes already logged! Message from ${senderName}: "${text.slice(0, 50)}"`);
      return null;
    }

    let type = 'تحويل فودافون كاش للمصنع';
    let beneficiary = 'المصنع';

    if (isTip) {
      type = 'إكرامية سائق / مندوب';
      beneficiary = text.replace(/^(?:اكراميه|إكراميه|اكرامية|إكرامية)\s*/, '').trim();
    } else if (isCash) {
      type = 'سحب كاش لخزينة المكتب (نقدي المكتب)';
      beneficiary = 'خزينة المكتب';
    }

    let channel = 'محفظة كاش المكتب (01015013929 / 01010632760)';
    const sName = (senderName || '').toLowerCase();
    const sId = (sender || '').toLowerCase();
    const textLower = text.toLowerCase();

    // STRICT GUARD 3: Deterministic Representative Wallet identification
    if (sName.includes('aboelezz') || sName.includes('ابوالعز') || sName.includes('أبو العز') || sId.includes('01099009123') || textLower.includes('أبو العز') || textLower.includes('ابو العز')) {
      channel = 'أ/ محمد أبو العز';
      if (!isTip && !isCash) type = 'تحويل للمصنع من أ/ محمد أبو العز';
    } else if (sName.includes('adel') || sName.includes('عادل') || sId.includes('01007700721') || sId.includes('01019800238') || textLower.includes('محمد عادل')) {
      channel = 'أ/ محمد عادل';
      if (!isTip && !isCash) type = 'تحويل للمصنع من أ/ محمد عادل';
    }

    return storage.saveOutflow({
      timestamp: messageTimestamp,
      date: messageDate,
      time: messageTime,
      type,
      beneficiary,
      amount,
      channel,
      sender: senderName || sender,
      whatsappMsgId: msgId,
      hasReceipt: hasMedia,
      notes: text
    });
  }

  // ==========================================
  // ORDERS PROCESSING
  // ==========================================
  findTargetOrderForEdit(sender, quotedText = '') {
    const orders = storage.getOrders();
    if (quotedText) {
      const match = quotedText.match(/ORD-[A-Za-z0-9\-]+/);
      if (match) {
        const found = orders.find(o => o.id === match[0]);
        if (found) return found;
      }
    }

    const oneHourAgo = Date.now() - 60 * 60 * 1000;
    return orders.find(o => {
      if (o.sender !== sender) return false;
      const orderTime = new Date(o.createdAt || o.messageTimestamp).getTime();
      return orderTime >= oneHourAgo;
    });
  }

  isWithinWorkingHours(config, dateObj = new Date()) {
    try {
      const tz = 'Africa/Cairo';
      const timeStr = dateObj.toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false });
      const dayName = dateObj.toLocaleDateString('en-US', { timeZone: tz, weekday: 'short' });
      const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
      const dayNum = dayMap[dayName];
      const offDays = Array.isArray(config.offDays) ? config.offDays : [];
      if (offDays.includes(dayNum)) return false;

      const start = config.workStartTime || '07:30';
      const end = config.workEndTime || '17:30';
      return timeStr >= start && timeStr <= end;
    } catch (e) {
      return true;
    }
  }

  flushPendingEntry(senderKey, entry) {
    if (!entry || !entry.data) return null;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.part1MessageId) delete this.pendingOrdersById[entry.part1MessageId];
    if (senderKey && this.pendingOrders[senderKey] === entry) delete this.pendingOrders[senderKey];

    return storage.saveOrder({
      ...entry.data,
      sender: entry.sender || senderKey || '',
      senderName: entry.senderName,
      groupName: entry.groupName,
      groupId: entry.jid,
      messageTimestamp: entry.messageTimestamp,
      messageDate: entry.messageDate,
      messageTime: entry.messageTime,
      part1MessageId: entry.part1MessageId || '',
      status: 'قيد التشغيل',
      isComplete: false,
    });
  }

  flushStaleHistoryPendingOrders() {
    const threeMinAgo = Date.now() - 3 * 60 * 1000;
    for (const [senderKey, entry] of Object.entries(this.pendingOrders)) {
      if (!entry || !entry.isHistory) continue;
      const ts = new Date(entry.messageTimestamp || 0).getTime();
      if (!ts || ts <= threeMinAgo) {
        const saved = this.flushPendingEntry(senderKey, entry);
        if (saved) {
          console.log(`📥 [HISTORY PENDING ORDER FLUSHED] ${saved.id} for ${saved.customerName || 'عميل'}`);
        }
      }
    }
  }

  async processOrderParsing(text, sender, senderName, groupName, messageDate = '', messageTime = '', messageTimestamp = '', groupId = '', reply = null, enableOrdersReplies = false, msgId = '', quotedStanzaId = '', quotedText = '', isHistory = false) {
    if (!text) return;
    const isPart1 = isOrderPart1(text);
    const isPart2 = isOrderPart2(text);

    const now = new Date();
    if (!messageDate) {
      const dd = String(now.getDate()).padStart(2, '0');
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      messageDate = `${dd}/${mm}/${now.getFullYear()}`;
    }
    if (!messageTime) messageTime = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
    if (!messageTimestamp) messageTimestamp = now.toISOString();

    const sendConfirmation = async (order) => {
      if (!reply || !enableOrdersReplies) return;
      const itemsList = (order.items && order.items.length > 0)
        ? order.items.map(it => `• ${it.raw || `${it.quantity} ${it.description}`}`).join('\n')
        : 'أصناف متنوعة';

      const phoneStr = order.phone ? `(${order.phone})` : '';
      const weightStr = order.weight ? `\n⚖️ *الوزن:* ${order.weight}` : '';
      const textureStr = order.texture ? ` | ${order.texture}` : '';
      const amountStr = (order.collectionAmount && Number(order.collectionAmount) > 0)
        ? `${Number(order.collectionAmount).toLocaleString('ar-EG')} ج.م`
        : 'مطلوب التواصل مع الفرع لمعرفة التحصيل';

      const card = (
        `✅ *تم اعتماد الطلبية بنجاح*\n` +
        `━━━━━━━━━━━━━━━━━\n` +
        `📌 *كود الطلب:* \`${order.id}\`\n` +
        `👤 *العميل:* ${order.customerName || 'عميل'} ${phoneStr}\n` +
        `💰 *المطلوب تحصيله:* ${amountStr}`
      );
      await reply(card);
    };

    // Case A: Full Order in a single message
    if (isPart1 && isPart2) {
      if (this.pendingOrders[sender]) {
        clearTimeout(this.pendingOrders[sender].timer);
        delete this.pendingOrders[sender];
      }

      const fullOrder = parseOrder(text, text);
      const saved = storage.saveOrder({
        ...fullOrder,
        sender,
        senderName,
        groupName,
        groupId,
        messageTimestamp,
        messageDate,
        messageTime,
        part1MessageId: msgId,
        part2MessageId: msgId,
        status: 'قيد التشغيل',
        isComplete: true,
      });
      console.log(`✅ [NEW FULL ORDER] Created ${saved.id} for ${saved.customerName || 'عميل'}`);
      await sendConfirmation(saved);
      return;
    }

    // Case B: Part 2 received (Collection Amount & Phone)
    if (isPart2) {
      // 1. Exact Quote / Reply matching by stanzaId or quotedText
      let matchedPending = (quotedStanzaId && this.pendingOrdersById[quotedStanzaId]) ? this.pendingOrdersById[quotedStanzaId] : null;
      if (!matchedPending && quotedText) {
        const qNorm = quotedText.trim().slice(0, 40);
        matchedPending = Object.values(this.pendingOrdersById).find(p => p.data?.rawPart1 && p.data.rawPart1.includes(qNorm)) || null;
      }

      if (matchedPending) {
        clearTimeout(matchedPending.timer);
        if (matchedPending.part1MessageId) delete this.pendingOrdersById[matchedPending.part1MessageId];
        if (this.pendingOrders[sender]?.part1MessageId === matchedPending.part1MessageId) delete this.pendingOrders[sender];

        const fullOrder = parseOrder(matchedPending.data.rawPart1, text);
        const saved = storage.saveOrder({
          ...fullOrder,
          sender,
          senderName,
          groupName,
          groupId,
          messageTimestamp,
          messageDate,
          messageTime,
          part1MessageId: matchedPending.part1MessageId || '',
          part2MessageId: msgId,
          status: 'قيد التشغيل',
          isComplete: true,
        });
        console.log(`🎉 [ORDER COMPLETED VIA EXACT QUOTE] Created ${saved.id} for ${saved.customerName}`);
        await sendConfirmation(saved);
        return;
      }

      if (quotedStanzaId) {
        const quotedOrder = storage.findOrderByMessageId(quotedStanzaId);
        if (quotedOrder) {
          const p2 = parsePart2(text);
          const updated = storage.updateOrder(quotedOrder.id, {
            collectionAmount: p2.collectionAmount || quotedOrder.collectionAmount,
            phone: p2.phone || quotedOrder.phone,
            rawPart2: text,
            part2MessageId: msgId,
            isComplete: true,
          });
          console.log(`🎉 [ORDER COMPLETED VIA QUOTED STORAGE] Updated ${updated.id} - التحصيل: ${updated.collectionAmount} EGP`);
          await sendConfirmation(updated);
          return;
        }
      }

      // 1b. If Part 2 explicitly quoted a Part 1 text that wasn't in memory/storage, use it BEFORE blind sender fallback!
      if (quotedText && isOrderPart1(quotedText)) {
        const fullOrder = parseOrder(quotedText, text);
        const saved = storage.saveOrder({
          ...fullOrder,
          sender,
          senderName,
          groupName,
          groupId,
          messageTimestamp,
          messageDate,
          messageTime,
          part1MessageId: quotedStanzaId || '',
          part2MessageId: msgId,
          status: 'قيد التشغيل',
          isComplete: true,
        });
        console.log(`🎉 [ORDER RECOVERED VIA QUOTED TEXT] Created ${saved.id} for ${saved.customerName}`);
        await sendConfirmation(saved);
        return;
      }

      // 2. Fallback to latest pending order from same sender (within 10 minutes only, to prevent cross-customer mixups)
      if (this.pendingOrders[sender]) {
        const prevEntry = this.pendingOrders[sender];
        const gapMs = Math.abs(new Date(messageTimestamp).getTime() - new Date(prevEntry.messageTimestamp || messageTimestamp).getTime());
        if (gapMs <= 10 * 60 * 1000) {
          if (prevEntry.timer) clearTimeout(prevEntry.timer);
          const p1Data = prevEntry.data;
          const p1MsgId = prevEntry.part1MessageId || '';
          if (p1MsgId) delete this.pendingOrdersById[p1MsgId];
          delete this.pendingOrders[sender];

          const fullOrder = parseOrder(p1Data.rawPart1, text);
          const saved = storage.saveOrder({
            ...fullOrder,
            sender,
            senderName,
            groupName,
            groupId,
            messageTimestamp: prevEntry.messageTimestamp || messageTimestamp,
            messageDate: prevEntry.messageDate || messageDate,
            messageTime: prevEntry.messageTime || messageTime,
            part1MessageId: p1MsgId,
            part2MessageId: msgId,
            status: 'قيد التشغيل',
            isComplete: true,
          });
          console.log(`🎉 [ORDER COMPLETED VIA TIMER MEMORY] Created ${saved.id} for ${saved.customerName}`);
          await sendConfirmation(saved);
          return;
        } else {
          // Old unrelated Part 1 -> flush it first
          this.flushPendingEntry(sender, prevEntry);
        }
      }

      const pendingOrder = storage.findPendingOrderBySender(sender, messageTimestamp);
      if (pendingOrder) {
        const p2 = parsePart2(text);
        const updated = storage.updateOrder(pendingOrder.id, {
          collectionAmount: p2.collectionAmount || pendingOrder.collectionAmount,
          phone: p2.phone || pendingOrder.phone,
          rawPart2: text,
          part2MessageId: msgId,
          isComplete: true,
        });
        console.log(`🎉 [ORDER COMPLETED VIA STORAGE] Updated ${updated.id} - التحصيل: ${updated.collectionAmount} EGP`);
        await sendConfirmation(updated);
        return;
      }
    }

    // Case C: Part 1 received (Items & Customer & Address)
    if (isPart1) {
      // If same sender already has an older uncompleted Part 1 in memory, save it first before replacing!
      if (this.pendingOrders[sender] && this.pendingOrders[sender].part1MessageId !== msgId) {
        this.flushPendingEntry(sender, this.pendingOrders[sender]);
      }

      const p1 = parsePart1(text);
      console.log(`⏳ [ORDER PART 1 RECEIVED] ${senderName} (${p1.customerName || 'عميل'}): ${isHistory ? 'Buffering for batch Part 2 match...' : 'Waiting 3 minutes for collection amount and phone...'}`);

      const timer = isHistory ? null : setTimeout(async () => {
        try {
          console.log(`⏱️ [ORDER TIMER EXPIRED] 3 minutes elapsed for ${p1.customerName}. Saving pending and sending reminder.`);
          const savedPending = storage.saveOrder({
            ...p1,
            sender,
            senderName,
            groupName,
            groupId,
            messageTimestamp,
            messageDate,
            messageTime,
            part1MessageId: msgId,
            status: 'قيد التشغيل',
            isComplete: false,
          });

          if (msgId) delete this.pendingOrdersById[msgId];
          if (this.pendingOrders[sender]?.part1MessageId === msgId) delete this.pendingOrders[sender];

          if (reply && enableOrdersReplies) {
            await reply(
              `💡 *تم رصد أصناف طلبية (${p1.customerName || 'العميل'})* ⏳\n` +
              `📌 *كود مؤقت:* ${savedPending.id}\n` +
              `برجاء إرسال *مبلغ التحصيل* و*رقم هاتف العميل* لاعتماد الطلبية بالكامل وإرسالها للتجهيز.`
            );
          }
        } catch (timerErr) {
          console.error('Error in order timer handler:', timerErr);
        }
      }, 3 * 60 * 1000);

      const pendingEntry = {
        data: p1,
        part1MessageId: msgId,
        timer,
        sender,
        senderName,
        groupName,
        jid: groupId,
        messageDate,
        messageTime,
        messageTimestamp,
        isHistory
      };
      if (msgId) this.pendingOrdersById[msgId] = pendingEntry;
      this.pendingOrders[sender] = pendingEntry;
      return;
    }
  }

  // ==========================================
  // TRANSFERS PROCESSING
  // ==========================================
  processTransferParsing(text, sender, senderName, groupName, messageDate = '', messageTime = '', messageTimestamp = '', groupId = '', hasMedia = false) {
    if (!text && !hasMedia) return;
    if (!isTransferMessage(text)) return;

    const now = new Date();
    if (!messageDate) {
      const dd = String(now.getDate()).padStart(2, '0');
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      messageDate = `${dd}/${mm}/${now.getFullYear()}`;
    }
    if (!messageTime) messageTime = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
    if (!messageTimestamp) messageTimestamp = now.toISOString();

    const parsed = parseTransfer(text);
    if (!parsed.customerName && !parsed.amount) return;

    const saved = storage.saveTransfer({
      ...parsed,
      sender,
      senderName,
      groupName,
      groupId,
      messageTimestamp,
      messageDate,
      messageTime,
      hasMedia,
      status: 'معتمد'
    });

    console.log(`💰 [TRANSFER SAVED] Created ${saved.id} for ${saved.customerName} - مبلغ: ${saved.amount} EGP (${saved.method})`);
    return saved;
  }

  // ==========================================
  // MESSAGE EDIT HANDLER
  // ==========================================
  async handleMessageEdit(groupId, targetId, newBody, sender, isCatchup = false, editTs = null, quotedStanzaId = '', quotedText = '') {
    if (!newBody) return;
    const now = new Date();
    const editTime = now.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit', hour12: true });
    const config = storage.getConfig();

    if (!isCatchup && config.enableSchedule !== false && !this.isWithinWorkingHours(config, now)) {
      console.log(`🌙 [EDIT IGNORED OUTSIDE WORKING HOURS]`);
      return;
    }

    const group = storage.getGroups().find(g => g.id === groupId);
    const groupName = group?.name || '';

    // 1. Orders group edit
    if (groupId === config.ordersGroupId) {
      // Update pending memory timers (both pendingOrdersById and pendingOrders[sender]) so Part 2 gets edited Part 1!
      if (targetId && this.pendingOrdersById && this.pendingOrdersById[targetId] && isOrderPart1(newBody)) {
        const p1 = parsePart1(newBody);
        this.pendingOrdersById[targetId].data = p1;
        this.pendingOrdersById[targetId].data.rawPart1 = newBody;
        console.log(`✏️ [PENDING ORDER BY ID UPDATED VIA EDIT] ${targetId} -> ${p1.customerName}`);
      }
      if (this.pendingOrders && this.pendingOrders[sender]) {
        const pOrder = this.pendingOrders[sender];
        if ((!pOrder.part1MessageId || pOrder.part1MessageId === targetId) && isOrderPart1(newBody)) {
          const p1 = parsePart1(newBody);
          this.pendingOrders[sender].data = p1;
          this.pendingOrders[sender].data.rawPart1 = newBody;
          console.log(`✏️ [PENDING ORDER PART 1 UPDATED VIA EDIT] for ${p1.customerName}`);
        }
      }

      // Match exact messageId first! Only fall back to recentOrder on live (non-catchup) edits for legacy orders.
      let recentOrder = storage.findOrderByMessageId(targetId);
      if (!recentOrder && !isCatchup) {
        recentOrder = storage.findRecentOrderBySender(sender);
      }
      if (!recentOrder) {
        if (isCatchup && (isOrderPart1(newBody) || isOrderPart2(newBody))) {
          const msgDateObj = editTs ? new Date(editTs) : new Date();
          const dp = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(msgDateObj);
          const getD = t => dp.find(p => p.type === t)?.value || '';
          const mTime = msgDateObj.toLocaleTimeString('en-US', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
          await this.processOrderParsing(newBody, sender, sender, groupName, `${getD('day')}/${getD('month')}/${getD('year')}`, mTime, msgDateObj.toISOString(), groupId, null, false, targetId, quotedStanzaId, quotedText, true);
          return;
        }
        console.log(`⚠️ [EDIT IGNORED] No matching order found for messageId=${targetId} (isCatchup=${isCatchup})`);
        return;
      }

      if (recentOrder) {
        let updatedPart1 = recentOrder.rawPart1;
        let updatedPart2 = recentOrder.rawPart2;
        if (recentOrder.part1MessageId === targetId || (!recentOrder.part1MessageId && isOrderPart1(newBody))) updatedPart1 = newBody;
        else if (recentOrder.part2MessageId === targetId || (!recentOrder.part2MessageId && isOrderPart2(newBody))) updatedPart2 = newBody;
        else if (isOrderPart1(newBody)) updatedPart1 = newBody;
        else if (isOrderPart2(newBody)) updatedPart2 = newBody;

        const reParsed = parseOrder(updatedPart1, updatedPart2);
        const history = recentOrder.editHistory || [];
        history.push({ time: editTime, new: newBody });

        const updated = storage.updateOrder(recentOrder.id, {
          ...reParsed,
          isEdited: true,
          editedAt: editTime,
          editHistory: history,
          rawPart1: updatedPart1,
          rawPart2: updatedPart2,
        });
        console.log(`✏️ [ORDER UPDATED VIA EDIT] ${recentOrder.id} (targetId=${targetId}) updated in Orders.`);

        const enableOrdersReplies = (config.enableOrdersBotReplies !== false) && (config.enableBotReplies !== false) && !isCatchup;
        if (enableOrdersReplies) {
          const amountStr = (updated.collectionAmount && Number(updated.collectionAmount) > 0)
            ? `${Number(updated.collectionAmount).toLocaleString('ar-EG')} ج.م`
            : 'مطلوب التواصل مع الفرع';
          const phoneStr = updated.phone ? `(${updated.phone})` : '';

          try {
            await this.sock.sendMessage(groupId, {
              text: `✏️ *تم تحديث بيانات الطلبية (تعديل)*\n` +
                    `━━━━━━━━━━━━━━━━━\n` +
                    `📌 *كود الطلب:* \`${updated.id}\`\n` +
                    `👤 *العميل:* ${updated.customerName || 'عميل'} ${phoneStr}\n` +
                    `💰 *المطلوب تحصيله:* ${amountStr}`
            });
          } catch (err) {
            console.warn('Could not send edit notification:', err.message);
          }
        }
      }
      return;
    }

    // 2. Transfers group edit
    if (groupId === config.transfersGroupId || groupName.includes('تحويلات')) {
      let recentTransfer = storage.findTransferByMessageId(targetId);
      if (!recentTransfer && !isCatchup) {
        recentTransfer = storage.findRecentTransferBySender(sender);
      }
      const parsedU = parseUnifiedTransfer(newBody);
      if (recentTransfer) {
        const reParsed = parsedU.isValid ? parsedU : parseTransfer(newBody);
        const history = recentTransfer.editHistory || [];
        history.push({ time: editTime, new: newBody });

        storage.updateTransfer(recentTransfer.id, {
          ...reParsed,
          isEdited: true,
          editedAt: editTime,
          editHistory: history,
          rawText: newBody,
        });
        console.log(`✏️ [TRANSFER UPDATED VIA EDIT] ${recentTransfer.id} updated in Transfers.`);
      } else if (parsedU.isValid && !parsedU.isOutflow && parsedU.amount > 0) {
        const msgDateObj = editTs ? new Date(editTs) : new Date();
        const dp = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(msgDateObj);
        const getD = t => dp.find(p => p.type === t)?.value || '';
        const mDate = `${getD('day')}/${getD('month')}/${getD('year')}`;
        const mTime = msgDateObj.toLocaleTimeString('en-US', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
        const saved = storage.saveTransfer({
          ...parsedU,
          sender,
          senderName: sender,
          groupName: groupName || 'تحويلات وسط الدلتا',
          groupId,
          messageTimestamp: msgDateObj.toISOString(),
          messageDate: mDate,
          messageTime: mTime,
          whatsappMsgId: targetId,
          status: 'معتمد'
        });
        console.log(`✏️ [TRANSFER RECOVERED VIA EDIT] ${saved.id} - ${saved.customerName} (${saved.amount} EGP)`);
      }
      return;
    }
  }

  // ==========================================
  // SILENT CATCH-UP & ON-DEMAND HISTORY SYNC
  // ==========================================
  async triggerSilentCatchupSync(startDateStr = '') {
    const ordersBefore = storage.getOrders().length;
    const transfersBefore = storage.getTransfers().length;
    const outflowsBefore = storage.getOutflows().length;

    let cutoffMs = Date.now() - 4 * 24 * 60 * 60 * 1000;
    if (startDateStr && /^\d{4}-\d{2}-\d{2}$/.test(String(startDateStr).trim())) {
      const parsedMs = new Date(`${startDateStr.trim()}T00:00:00+02:00`).getTime();
      if (!isNaN(parsedMs)) cutoffMs = parsedMs;
    }
    this.customHistoryCutoffMs = cutoffMs;
    const cutoffIso = new Date(cutoffMs).toISOString();

    console.log(`🔄 [SILENT CATCH-UP SYNC] Starting silent recovery since ${cutoffIso}...`);

    // Layer 1: Replay any raw messages already stored locally in messages.json
    const config = storage.getConfig();
    const targetGroupIds = [
      config.ordersGroupId,
      config.transfersGroupId,
      config.factoryTransfersGroupId
    ].filter(Boolean);

    for (const gid of targetGroupIds) {
      const savedRaw = storage.getMessagesByGroupSince(gid, cutoffIso);
      for (const rm of savedRaw) {
        if (!rm.body) continue;
        const syntheticMsg = {
          key: {
            remoteJid: rm.groupId || gid,
            id: rm.id,
            participant: rm.sender,
            fromMe: Boolean(rm.fromMe)
          },
          pushName: rm.senderName || rm.sender,
          messageTimestamp: Math.floor(new Date(rm.timestamp).getTime() / 1000),
          message: { conversation: rm.body }
        };
        try {
          await this.handleBaileysMessage(syntheticMsg, true);
        } catch (e) {}
      }
    }
    this.flushStaleHistoryPendingOrders();

    // Layer 2 & 3: Request fresh history chunks directly from WhatsApp phone (100% silent PDO)
    if (this.sock && this.status === 'CONNECTED') {
      try {
        // Layer 2: Regenerate recent bootstrap/recent history chunks from phone
        const credsPath = path.join(this.authDir, 'creds.json');
        if (fs.existsSync(credsPath) && typeof this.sock.sendPeerDataOperationMessage === 'function') {
          const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
          const histList = creds.processedHistoryMessages || [];
          const chunksToRetry = [];
          if (histList.length > 0) chunksToRetry.push({ entry: histList[0], syncType: 0, chunkOrder: 0 });
          if (histList.length > 1) chunksToRetry.push({ entry: histList[histList.length - 1], syncType: 3, chunkOrder: 0 });

          for (const item of chunksToRetry) {
            const chunkId = item.entry?.key?.id;
            if (!chunkId) continue;
            await this.sock.sendPeerDataOperationMessage({
              peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_CHUNK_RETRY,
              historySyncChunkRetryRequest: {
                syncType: item.syncType,
                chunkOrder: item.chunkOrder,
                chunkNotificationId: chunkId,
                regenerateChunk: true
              }
            }).catch(err => console.warn('Chunk retry PDO notice:', err.message));
          }

          // Also request recent group history sync via FULL_HISTORY_SYNC_ON_DEMAND (7 days)
          await this.sock.sendPeerDataOperationMessage({
            peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.FULL_HISTORY_SYNC_ON_DEMAND,
            fullHistorySyncOnDemandRequest: {
              requestMetadata: { requestId: `sync-${Date.now()}` },
              historySyncConfig: {
                fullSyncDaysLimit: 7,
                fullSyncSizeMbLimit: 50,
                storageQuotaMb: 100,
                recentSyncDaysLimit: 7,
                supportGroupHistory: true,
                onDemandReady: true
              }
            }
          }).catch(err => console.warn('Full history on-demand PDO notice:', err.message));
        }

        // Layer 3: On-demand per-group message history fetch
        if (typeof this.sock.fetchMessageHistory === 'function') {
          for (const gid of targetGroupIds) {
            const latestMsg = storage.getLatestMessageForGroup(gid);
            if (latestMsg && latestMsg.id) {
              const latestTs = new Date(latestMsg.timestamp).getTime();
              await this.sock.fetchMessageHistory(
                150,
                { remoteJid: gid, fromMe: Boolean(latestMsg.fromMe), id: latestMsg.id },
                latestTs
              ).catch(err => console.warn(`fetchMessageHistory (${gid}) notice:`, err.message));
            }
          }
        }

        // Wait briefly for phone PDO response chunks to arrive and process
        await new Promise(resolve => setTimeout(resolve, 6500));
        this.flushStaleHistoryPendingOrders();
      } catch (err) {
        console.warn('Silent PDO sync warning:', err.message);
      }
    }

    const newOrders = storage.getOrders().length - ordersBefore;
    const newTransfers = storage.getTransfers().length - transfersBefore;
    const newOutflows = storage.getOutflows().length - outflowsBefore;

    console.log(`✅ [SILENT CATCH-UP SYNC COMPLETE] +${newOrders} orders, +${newTransfers} transfers, +${newOutflows} outflows.`);
    return {
      success: true,
      newOrders,
      newTransfers,
      newOutflows,
      message: `تمت المزامنة الصامتة بنجاح: +${newOrders} طلبية، +${newTransfers} تحويل، +${newOutflows} منصرف (بدون أي ردود على الجروبات)`
    };
  }

  async syncHistory(startDateStr, maxLimit = 1000) {
    return this.triggerSilentCatchupSync(startDateStr);
  }

  async syncTransfersHistory(startDateStr, maxLimit = 1000) {
    return this.triggerSilentCatchupSync(startDateStr);
  }

  getReceiptMediaInfo(msgContent) {
    if (!msgContent) return null;
    if (msgContent.imageMessage) {
      return { node: msgContent.imageMessage, mimeType: msgContent.imageMessage.mimetype || 'image/jpeg' };
    }
    const doc = msgContent.documentMessage;
    if (doc) {
      const mime = String(doc.mimetype || '').toLowerCase();
      const fname = String(doc.fileName || '').toLowerCase();
      if (mime.includes('pdf') || fname.endsWith('.pdf') || mime.startsWith('image/')) {
        return { node: doc, mimeType: mime.includes('pdf') || fname.endsWith('.pdf') ? 'application/pdf' : mime };
      }
    }
    return null;
  }

  // ==========================================
  // GEMINI VISION RECEIPT AUDIT (PRIVATE / SILENT)
  // ==========================================
  async processReceiptVisionAudit(rawMsg, msgContent, meta = {}) {
    const mediaInfo = this.getReceiptMediaInfo(msgContent);
    if (!visionAudit.isConfigured() || !rawMsg || !mediaInfo) return null;
    const mimeType = mediaInfo.mimeType;
    const buffer = await downloadMediaMessage(
      rawMsg,
      'buffer',
      {},
      {
        logger: pino({ level: 'silent' }),
        reuploadRequest: this.sock ? this.sock.updateMediaMessage : undefined
      }
    );
    if (!buffer || !buffer.length) return null;

    const imageFile = storage.saveReceiptImage(meta.msgId || Date.now(), buffer, mimeType);
    const vision = await visionAudit.analyzeReceiptImage(buffer, mimeType, meta.captionHint || '');
    const existingRef = vision.referenceNumber ? storage.findReceiptAuditByRef(vision.referenceNumber) : null;
    const comparison = visionAudit.compareReceiptWithText(vision, meta.textData || {}, existingRef);

    const savedAudit = storage.saveReceiptAudit({
      whatsappMsgId: meta.msgId || '',
      linkedRecordId: meta.linkedRecordId || '',
      linkedRecordType: meta.linkedRecordType || '',
      date: meta.date || '',
      time: meta.time || '',
      senderName: meta.senderName || '',
      imageFile,
      textData: meta.textData || {},
      vision,
      auditStatus: comparison.auditStatus,
      issues: comparison.issues || []
    });

    console.log(`👁️ [GEMINI VISION AUDIT] ${savedAudit.id} | status=${savedAudit.auditStatus} | amount=${vision.amount} | ref=${vision.referenceNumber || '-'}`);
    return savedAudit;
  }

  async scanRecentGroupReceipts(limit = 2) {
    if (!visionAudit.isConfigured()) throw new Error('GEMINI_API_KEY غير مضبوط');
    if (!this.sock || this.status !== 'CONNECTED') throw new Error('البوت غير متصل بواتساب');

    const config = storage.getConfig();
    const gid = config.transfersGroupId || '120363381121464534@g.us';
    const latestMsg = storage.getLatestMessageForGroup(gid);
    if (!latestMsg || !latestMsg.id) throw new Error('لا توجد رسالة مرجعية للجروب');

    const collected = [];
    const onHist = ({ messages }) => {
      if (!Array.isArray(messages)) return;
      for (const m of messages) {
        if (m.key?.remoteJid !== gid) continue;
        let mc = m.message;
        if (mc?.ephemeralMessage) mc = mc.ephemeralMessage.message;
        if (mc?.viewOnceMessage) mc = mc.viewOnceMessage.message;
        if (mc?.viewOnceMessageV2) mc = mc.viewOnceMessageV2.message;
        if (mc?.documentWithCaptionMessage) mc = mc.documentWithCaptionMessage.message;
        if (mc?.editedMessage) mc = mc.editedMessage.message;
        if (this.getReceiptMediaInfo(mc)) {
          collected.push({ rawMsg: m, msgContent: mc, ts: extractTimestampSec(m.messageTimestamp) });
        }
      }
    };

    this.sock.ev.on('messaging-history.set', onHist);
    try {
      await this.sock.fetchMessageHistory(
        40,
        { remoteJid: gid, fromMe: Boolean(latestMsg.fromMe), id: latestMsg.id },
        new Date(latestMsg.timestamp).getTime()
      );
      await new Promise(r => setTimeout(r, 7000));
    } finally {
      this.sock.ev.off('messaging-history.set', onHist);
    }

    collected.sort((a, b) => b.ts - a.ts);
    const unique = [];
    const seenIds = new Set();
    for (const item of collected) {
      const id = item.rawMsg.key?.id;
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      unique.push(item);
      if (unique.length >= limit) break;
    }

    const results = [];
    for (const item of unique) {
      const mediaInfo = this.getReceiptMediaInfo(item.msgContent);
      const buffer = await downloadMediaMessage(
        item.rawMsg,
        'buffer',
        {},
        { logger: pino({ level: 'silent' }), reuploadRequest: this.sock.updateMediaMessage }
      );
      const msgId = item.rawMsg.key?.id || '';
      const imageFile = storage.saveReceiptImage(msgId, buffer, mediaInfo.mimeType);
      // Blind extraction: pass EMPTY captionHint & empty textData!
      const vision = await visionAudit.analyzeReceiptImage(buffer, mediaInfo.mimeType, '');
      const d = new Date(item.ts * 1000);
      const dp = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(d);
      const getD = t => dp.find(p => p.type === t)?.value || '';
      const savedAudit = storage.saveReceiptAudit({
        whatsappMsgId: msgId,
        linkedRecordType: 'blind_scan',
        date: `${getD('day')}/${getD('month')}/${getD('year')}`,
        time: d.toLocaleTimeString('en-US', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }),
        senderName: item.rawMsg.pushName || item.rawMsg.key?.participant || '-',
        imageFile,
        textData: {},
        vision,
        auditStatus: 'bare_extracted',
        issues: ['فحص أعمى مباشر من الإيصال بدون نص الموظف']
      });
      results.push(savedAudit);
    }
    return { success: true, count: results.length, results };
  }

  // ==========================================
  // DASHBOARD CONTROLS (Logout, Restart, Test)
  // ==========================================
  async logout() {
    try {
      if (this.sock) {
        await this.sock.logout().catch(() => {});
        this.sock.end(new Error('User logged out from dashboard'));
      }
    } catch (e) {
      console.warn('Logout error:', e.message);
    }
    if (fs.existsSync(this.authDir)) {
      fs.rmSync(this.authDir, { recursive: true, force: true });
    }
    this.status = 'DISCONNECTED';
    this.userProfile = null;
    this.sock = null;
    this.qrDataUrl = null;
    this.isInitializing = false;
    setTimeout(() => this.init(), 1000);
    return { success: true, message: 'تم تسجيل الخروج ومسح الجلسة، جاري تجهيز رمز QR جديد' };
  }

  async restart() {
    try {
      if (this.sock) {
        this.sock.end(new Error('User restarted socket from dashboard'));
      }
    } catch (e) {}
    this.sock = null;
    this.isInitializing = false;
    setTimeout(() => this.init(), 1000);
    return { success: true, message: 'جاري إعادة تشغيل محرك البوت...' };
  }

  async sendTestMessage(targetJid, text) {
    if (!this.sock || this.status !== 'CONNECTED') {
      throw new Error('البوت غير متصل حالياً بواتساب');
    }
    if (!targetJid) {
      throw new Error('لم يتم تحديد معرف الجروب أو الرقم');
    }
    await this.sock.sendMessage(targetJid, { text });
    return { success: true, message: 'تم إرسال الرسالة التجريبية بنجاح' };
  }
}

const manager = new WhatsAppManager();
module.exports = manager;
