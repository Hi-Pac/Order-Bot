import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  proto,
  WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import { isBotSupabaseConfigured, isGeminiConfigured } from '../config/env';
import { logger } from '../lib/logger';
import { sendTelegramAlert } from '../lib/notifier';
import { backgroundQueue } from '../lib/queue';
import { getSettings } from '../lib/supabase';
import { formatCairoDate, formatCairoTime } from '../parsers/normalize';
import { db } from '../repositories/db';
import { requestEmployeeWarningApproval } from '../services/hitl-approval';
import { runVisionAuditPipeline } from '../services/vision-audit';
import { BotSettings } from '../types/models';
import { useSupabaseAuthState } from './auth-state';
import { flushExpiredPendingOrders, handleOrderEdit, handleOrderGroupMessage } from './order-handler';
import {
  handleFactoryGroupMessage,
  handleTransferGroupMessage,
  handleTransferOrOutflowEdit,
  MediaDownloadPayload,
} from './transfer-handler';

function extractTimestampSec(ts: unknown): number {
  if (!ts) return 0;
  if (typeof ts === 'number') return ts;
  if (typeof ts === 'bigint') return Number(ts);
  if (typeof ts === 'object' && ts !== null) {
    const obj = ts as { toNumber?: () => number; low?: number; high?: number };
    if (typeof obj.toNumber === 'function') return obj.toNumber();
    if (typeof obj.low === 'number') return (obj.high ? obj.high * 4294967296 : 0) + (obj.low >>> 0);
  }
  const n = Number(ts);
  return Number.isNaN(n) ? 0 : n;
}

function unwrapMessageContent(raw: proto.IMessage | null | undefined): proto.IMessage | null {
  let mc = raw || null;
  if (mc?.ephemeralMessage?.message) mc = mc.ephemeralMessage.message;
  if (mc?.viewOnceMessage?.message) mc = mc.viewOnceMessage.message;
  if (mc?.viewOnceMessageV2?.message) mc = mc.viewOnceMessageV2.message;
  if (mc?.documentWithCaptionMessage?.message) mc = mc.documentWithCaptionMessage.message;
  if (mc?.editedMessage?.message) mc = mc.editedMessage.message;
  return mc;
}

function getReceiptMediaInfo(mc: proto.IMessage | null): { mimeType: string } | null {
  if (!mc) return null;
  if (mc.imageMessage) return { mimeType: mc.imageMessage.mimetype || 'image/jpeg' };
  const doc = mc.documentMessage;
  if (doc) {
    const mime = String(doc.mimetype || '').toLowerCase();
    const fname = String(doc.fileName || '').toLowerCase();
    if (mime.includes('pdf') || fname.endsWith('.pdf') || mime.startsWith('image/')) {
      return { mimeType: mime.includes('pdf') || fname.endsWith('.pdf') ? 'application/pdf' : mime };
    }
  }
  return null;
}

export class WhatsAppManager {
  public sock: WASocket | null = null;
  public status: 'DISCONNECTED' | 'QR_READY' | 'CONNECTING' | 'CONNECTED' | 'ERROR' = 'DISCONNECTED';
  public qrDataUrl: string | null = null;
  public userProfile: { id?: string; name?: string } | null = null;
  public lastError = '';

  private isInitializing = false;
  private reconnectAttempts = 0;
  private wasOutageAlerted = false;
  private clearAuthFn: (() => Promise<void>) | null = null;
  private groupNameCache = new Map<string, string>();
  private pendingBareMedia = new Map<string, { timer: NodeJS.Timeout; timestamp: number }>();
  private recentGroupMedia = new Map<string, { payload: MediaDownloadPayload; timestamp: number }>();
  private lastGapBackfillByGroup = new Map<string, number>();
  private maintenanceTimer: NodeJS.Timeout | null = null;

  public startMaintenanceLoop(): void {
    if (this.maintenanceTimer) return;
    this.maintenanceTimer = setInterval(async () => {
      try {
        // Prune stale recentGroupMedia > 10 minutes
        const cutoff = Date.now() - 10 * 60 * 1000;
        for (const [k, v] of this.recentGroupMedia.entries()) {
          if (v.timestamp < cutoff) this.recentGroupMedia.delete(k);
        }
        // Flush expired DB-persisted pending Part 1 orders
        if (isBotSupabaseConfigured()) {
          const settings = await getSettings();
          const within = this.isWithinWorkingHours(settings, new Date());
          await flushExpiredPendingOrders(
            async (jid, text) => {
              if (this.sock && this.status === 'CONNECTED') {
                await this.sock.sendMessage(jid, { text });
              }
            },
            settings,
            within
          );
        }
      } catch (err) {
        logger.warn({ err }, 'Maintenance tick warning');
      }
    }, 20_000);
  }

  public isWithinWorkingHours(settings: BotSettings, dateObj = new Date()): boolean {
    try {
      const tz = 'Africa/Cairo';
      const timeStr = dateObj.toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false });
      const dayName = dateObj.toLocaleDateString('en-US', { timeZone: tz, weekday: 'short' });
      const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
      const dayNum = dayMap[dayName];
      if (Array.isArray(settings.off_days) && settings.off_days.includes(dayNum)) return false;
      const start = settings.work_start_time || '07:30';
      const end = settings.work_end_time || '17:30';
      return timeStr >= start && timeStr <= end;
    } catch {
      return true;
    }
  }

  private isRelevantBusinessGroup(jid: string, groupName: string, settings: BotSettings): boolean {
    if (!jid || !jid.endsWith('@g.us')) return false;
    if (settings.orders_group_id && jid === settings.orders_group_id) return true;
    if (settings.transfers_group_id && jid === settings.transfers_group_id) return true;
    if (settings.factory_transfers_group_id && jid === settings.factory_transfers_group_id) return true;
    const name = groupName || this.groupNameCache.get(jid) || '';
    if (!name) return false;
    if (name === (settings.orders_group_name || 'طلبيات وسط الدلتا')) return true;
    if (name === (settings.transfers_group_name || 'تحويلات وسط الدلتا')) return true;
    if (name.includes('تحويل فودافون') && !name.includes('مرتجع')) return true;
    return false;
  }

  public async init(): Promise<void> {
    if (this.isInitializing) return;
    if (!isBotSupabaseConfigured()) {
      logger.warn('BOT_SUPABASE_URL/KEY not configured yet — WhatsApp engine standing by until .env is configured.');
      this.status = 'DISCONNECTED';
      return;
    }

    this.isInitializing = true;
    this.status = 'CONNECTING';
    this.startMaintenanceLoop();

    try {
      const { state, saveCreds, clearAuthState } = await useSupabaseAuthState();
      this.clearAuthFn = clearAuthState;

      let version: [number, number, number] = [2, 3000, 1043857760];
      try {
        const fetched = await fetchLatestBaileysVersion();
        version = fetched.version;
      } catch {
        // Use fallback version
      }

      this.sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: ['Al Haramain ERP V2', 'Chrome', '131.0.0'],
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
      });

      this.sock.ev.on('creds.update', saveCreds);

      this.sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          this.status = 'QR_READY';
          qrcodeTerminal.generate(qr, { small: true });
          this.qrDataUrl = await QRCode.toDataURL(qr).catch(() => null);
        }

        if (connection === 'close') {
          const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut;

          this.status = 'DISCONNECTED';
          this.userProfile = null;
          this.qrDataUrl = null;
          this.isInitializing = false;

          if (loggedOut) {
            logger.error('WhatsApp session logged out! Clearing cloud auth state and alerting admin.');
            await clearAuthState().catch(() => {});
            await sendTelegramAlert(
              '🚨 <b>تنبيه عاجل — خروج جلسة واتساب (Logged Out)</b>\nيرجى فتح لوحة التحكم ومسح رمز QR جديد لإعادة تشغيل البوت.',
              { dedupeKey: 'wa_logged_out', cooldownMs: 10 * 60 * 1000 }
            );
            this.reconnectAttempts = 0;
            setTimeout(() => void this.init(), 3000);
          } else {
            this.reconnectAttempts++;
            const backoffMs = Math.min(60_000, 3_000 * Math.pow(2, Math.min(this.reconnectAttempts - 1, 5)));
            logger.warn({ statusCode, attempt: this.reconnectAttempts, backoffMs }, 'WhatsApp disconnected; scheduling exponential backoff reconnect');

            if (this.reconnectAttempts >= 3 && !this.wasOutageAlerted) {
              this.wasOutageAlerted = true;
              await sendTelegramAlert(
                `⚠️ <b>تنبيه انقطاع اتصال واتساب</b>\nانقطع اتصال البوت (${this.reconnectAttempts} محاولات متتالية، كود: ${statusCode ?? 'unknown'}). جاري إعادة المحاولة تلقائياً.`,
                { dedupeKey: 'wa_disconnect', cooldownMs: 15 * 60 * 1000 }
              );
            }
            setTimeout(() => void this.init(), backoffMs);
          }
        } else if (connection === 'open') {
          logger.info('WhatsApp Baileys V2 CONNECTED (Cloud Auth)');
          this.status = 'CONNECTED';
          this.qrDataUrl = null;
          this.userProfile = this.sock?.user || null;
          this.isInitializing = false;

          if (this.wasOutageAlerted) {
            this.wasOutageAlerted = false;
            await sendTelegramAlert('✅ <b>تمت استعادة اتصال بوت واتساب بنجاح!</b>\nالبوت يعمل الآن بشكل طبيعي.', {
              dedupeKey: 'wa_recovered',
              cooldownMs: 60_000,
            });
          }
          this.reconnectAttempts = 0;

          setTimeout(() => {
            void this.refreshChats();
          }, 3000);
        }
      });

      this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (!Array.isArray(messages)) return;
        const sorted = [...messages].sort(
          (a, b) => extractTimestampSec(a.messageTimestamp) - extractTimestampSec(b.messageTimestamp)
        );
        for (const msg of sorted) {
          try {
            await this.handleBaileysMessage(msg, type !== 'notify');
          } catch (err) {
            logger.error({ err, msgId: msg.key?.id }, 'Error handling WhatsApp message');
          }
        }
      });

      this.sock.ev.on('messaging-history.set', async ({ messages }) => {
        if (!Array.isArray(messages)) return;
        const settings = await getSettings();
        const cutoffMs = Date.now() - 4 * 24 * 60 * 60 * 1000;
        const relevant = messages
          .filter((m) => this.isRelevantBusinessGroup(m.key?.remoteJid || '', '', settings))
          .filter((m) => extractTimestampSec(m.messageTimestamp) * 1000 >= cutoffMs)
          .sort((a, b) => extractTimestampSec(a.messageTimestamp) - extractTimestampSec(b.messageTimestamp));

        for (const msg of relevant) {
          try {
            await this.handleBaileysMessage(msg, true);
          } catch (err) {
            logger.warn({ err }, 'History sync message warning');
          }
        }
      });
    } catch (err) {
      this.status = 'ERROR';
      this.lastError = err instanceof Error ? err.message : String(err);
      logger.error({ err }, 'Failed initializing WhatsAppManager');
    } finally {
      this.isInitializing = false;
    }
  }

  public async requestPairingCode(phoneNumber: string): Promise<string> {
    if (!this.sock) throw new Error('واتساب غير مهيأ حالياً، برجاء الانتظار ثواني والمحاولة');
    const clean = phoneNumber.replace(/[^0-9]/g, '');
    return this.sock.requestPairingCode(clean);
  }

  public async refreshChats() {
    if (!this.sock || this.status !== 'CONNECTED') {
      return isBotSupabaseConfigured() ? db.getGroups() : [];
    }
    try {
      const participating = await this.sock.groupFetchAllParticipating();
      const fetched = Object.values(participating).map((g) => ({
        id: g.id,
        name: g.subject || 'جروب بدون اسم',
        unread_count: 0,
      }));
      for (const g of fetched) this.groupNameCache.set(g.id, g.name);
      await db.upsertGroups(fetched);
      return db.getGroups();
    } catch (err) {
      logger.warn({ err }, 'refreshChats warning');
      return db.getGroups();
    }
  }

  private buildMediaPayload(rawMsg: proto.IWebMessageInfo, mc: proto.IMessage | null): MediaDownloadPayload | null {
    const info = getReceiptMediaInfo(mc);
    if (!info) return null;
    return {
      mimeType: info.mimeType,
      msgId: rawMsg.key?.id || '',
      downloadBuffer: async () => {
        const buf = await downloadMediaMessage(
          rawMsg as Parameters<typeof downloadMediaMessage>[0],
          'buffer',
          {},
          {
            logger: pino({ level: 'silent' }),
            reuploadRequest: (msg) =>
              this.sock ? this.sock.updateMediaMessage(msg) : Promise.resolve(msg),
          }
        );
        return Buffer.isBuffer(buf) ? buf : null;
      },
    };
  }

  private async handleBaileysMessage(m: proto.IWebMessageInfo, isHistory = false): Promise<void> {
    if (!m.message) return;
    const jid = m.key?.remoteJid || '';
    if (!jid.endsWith('@g.us')) return;

    const mc = unwrapMessageContent(m.message);
    if (!mc) return;

    const settings = await getSettings();

    // 1. Handle Message Edits (Protocol Type 14) — NOW recorded silently even outside working hours!
    if (mc.protocolMessage?.type === 14) {
      const edited = mc.protocolMessage.editedMessage;
      const newBody =
        edited?.conversation || edited?.extendedTextMessage?.text || edited?.imageMessage?.caption || '';
      const targetId = mc.protocolMessage.key?.id || '';
      const sender = m.key?.participant || jid;
      const editTsMs = extractTimestampSec(m.messageTimestamp) * 1000 || Date.now();
      const isCatchup = isHistory || Date.now() - editTsMs > 120_000;
      const outsideHours = settings.enable_schedule !== false && !this.isWithinWorkingHours(settings, new Date(editTsMs));
      const groupName = this.groupNameCache.get(jid) || '';

      const isOrders = jid === settings.orders_group_id || groupName === settings.orders_group_name;
      const isTransfers = jid === settings.transfers_group_id || groupName.includes('تحويلات');

      if (isOrders && newBody) {
        const canReply =
          settings.enable_bot_replies !== false &&
          settings.enable_orders_bot_replies !== false &&
          !isCatchup &&
          !outsideHours;
        await handleOrderEdit({
          groupId: jid,
          targetId,
          newBody,
          sender,
          isCatchup,
          canReply,
          sendMessage: async (targetJid, text) => {
            if (this.sock) await this.sock.sendMessage(targetJid, { text });
          },
        });
      } else if (isTransfers && newBody) {
        const dt = new Date(editTsMs);
        await handleTransferOrOutflowEdit({
          groupId: jid,
          groupName,
          targetId,
          newBody,
          sender,
          isCatchup,
          editTsIso: dt.toISOString(),
          editDate: formatCairoDate(dt),
          editTime: formatCairoTime(dt),
        });
      }
      return;
    }

    // 2. Handle Deletions / Revokes (Protocol Type 0)
    if (mc.protocolMessage?.type === 0) {
      const revokedId = mc.protocolMessage.key?.id;
      if (revokedId) {
        await db.deletePendingOrder(revokedId).catch(() => {});
        const existing = await db.findOrderByMessageId(revokedId);
        if (existing && !existing.is_complete) {
          await db.deleteOrder(existing.id);
        }
      }
      return;
    }

    if (mc.protocolMessage || mc.reactionMessage || mc.pollUpdateMessage) return;

    let groupName = this.groupNameCache.get(jid) || '';
    if (!groupName && !isHistory && this.sock) {
      try {
        const meta = await this.sock.groupMetadata(jid);
        groupName = meta.subject || '';
        if (groupName) {
          this.groupNameCache.set(jid, groupName);
          await db.upsertGroups([{ id: jid, name: groupName }]).catch(() => {});
        }
      } catch {
        groupName = 'جروب واتساب';
      }
    }

    if (!this.isRelevantBusinessGroup(jid, groupName, settings)) return;

    const rawBody =
      mc.conversation || mc.extendedTextMessage?.text || mc.imageMessage?.caption || mc.documentMessage?.caption || '';
    const body = rawBody.trim();
    const hasMedia = Boolean(mc.imageMessage || mc.documentMessage);
    const sender = m.key?.participant || jid;
    const contactName = m.pushName || sender;
    const fromMe = Boolean(m.key?.fromMe);
    const msgId = m.key?.id || '';

    const isTransfersGroup = settings.transfers_group_id
      ? jid === settings.transfers_group_id
      : groupName === (settings.transfers_group_name || 'تحويلات وسط الدلتا');
    const isFactoryGroup =
      jid === settings.factory_transfers_group_id ||
      (groupName.includes('تحويل فودافون') && !groupName.includes('مرتجع'));

    const mediaPayload = this.buildMediaPayload(m, mc);

    // 3a. Bare Media in Factory Group -> queue Vision audit immediately (no group spam reply)
    if (isFactoryGroup && hasMedia && body.length < 3 && !isHistory) {
      if (mediaPayload && isGeminiConfigured()) {
        backgroundQueue.enqueue(`vision:factory-bare:${msgId}`, async () => {
          const buf = await mediaPayload.downloadBuffer();
          if (!buf) return;
          await runVisionAuditPipeline({
            buffer: buf,
            mimeType: mediaPayload.mimeType,
            msgId,
            linkedRecordType: 'bare_image',
            senderName: contactName,
          });
        });
      }
      return;
    }

    // 3b. Bare Media (Image/PDF without text) in Transfers Group -> 2-min grace period + async Vision
    if (isTransfersGroup && hasMedia && body.length < 3 && !fromMe && !isHistory) {
      if (mediaPayload) {
        this.recentGroupMedia.set(sender, { payload: mediaPayload, timestamp: Date.now() });
      }
      const existingTimer = this.pendingBareMedia.get(sender);
      if (existingTimer) clearTimeout(existingTimer.timer);

      const timer = setTimeout(async () => {
        this.pendingBareMedia.delete(sender);
        if (mediaPayload && isGeminiConfigured()) {
          backgroundQueue.enqueue(`vision:bare:${msgId}`, async () => {
            const buf = await mediaPayload.downloadBuffer();
            if (!buf) return;
            await runVisionAuditPipeline({
              buffer: buf,
              mimeType: mediaPayload.mimeType,
              msgId,
              linkedRecordType: 'bare_image',
              senderName: contactName,
            });
          });
        }
        const cfg = await getSettings();
        if (cfg.enable_bot_replies === false || cfg.enable_transfers_bot_replies === false || cfg.enable_transfers_processing === false) {
          return;
        }
        if (this.sock && this.status === 'CONNECTED') {
          const bareWarning =
            `⚠️ *تنبيه: صورة بدون بيانات التحويل*\n` +
            `━━━━━━━━━━━━━━━━━\n` +
            `⏱️ تم إرسال صورة إيصال أعلاه منذ دقيقتين دون إرفاق بيانات التحويل حتى الآن.\n\n` +
            `📌 *يرجى إرسال بيانات التحويل طبقاً "للرسالة المثبتة 📌" بأعلى الجروب لاعتماد وتسجيل الحركة بالمنظومة.*`;

          await requestEmployeeWarningApproval({
            kind: 'bare_media_warning',
            groupId: jid,
            groupName: groupName || 'تحويلات وسط الدلتا',
            senderName: contactName || sender,
            rawMessage: '(صورة / ملف إيصال بدون نص مرفق)',
            detectedReason: 'أُرسلت صورة إيصال بدون كتابة بيانات التحويل النصية لمدة دقيقتين',
            proposedReply: bareWarning,
            sendDirectly: async () => {
              if (this.sock && this.status === 'CONNECTED') {
                await this.sock.sendMessage(jid, { text: bareWarning });
              }
            },
          });
        }
      }, 120_000);

      this.pendingBareMedia.set(sender, { timer, timestamp: Date.now() });
      return;
    }

    if (body.length < 3) return;

    if (isTransfersGroup && this.pendingBareMedia.has(sender)) {
      clearTimeout(this.pendingBareMedia.get(sender)!.timer);
      this.pendingBareMedia.delete(sender);
    }

    if (msgId && (await db.isDeletedMsgId(msgId))) return;

    const rawSec = extractTimestampSec(m.messageTimestamp);
    const msgTimestamp = rawSec > 0 ? rawSec * 1000 : Date.now();
    const msgDateObj = new Date(msgTimestamp);
    const messageTsIso = msgDateObj.toISOString();
    const messageDate = formatCairoDate(msgDateObj);
    const messageTime = formatCairoTime(msgDateObj);

    const isCatchup = isHistory || Date.now() - msgTimestamp > 120_000;
    const outsideWorkingHours = settings.enable_schedule !== false && !this.isWithinWorkingHours(settings, msgDateObj);

    // Smart Gap Backfill if >20m gap detected
    if (!isHistory && msgId && this.sock && this.status === 'CONNECTED' && typeof this.sock.fetchMessageHistory === 'function') {
      const prevLatest = await db.getLatestMessageForGroup(jid);
      const prevTs = prevLatest ? new Date(prevLatest.message_ts || 0).getTime() : 0;
      const lastBackfill = this.lastGapBackfillByGroup.get(jid) || 0;
      if (Date.now() - lastBackfill > 10 * 60 * 1000 && (!prevTs || msgTimestamp - prevTs > 20 * 60 * 1000)) {
        this.lastGapBackfillByGroup.set(jid, Date.now());
        void this.sock
          .fetchMessageHistory(150, { remoteJid: jid, fromMe, id: msgId }, msgTimestamp)
          .catch(() => {});
      }
    }

    await db
      .saveMessage({
        id: msgId || String(Date.now()),
        message_ts: messageTsIso,
        sender,
        sender_name: contactName,
        from_me: fromMe,
        group_id: jid,
        group_name: groupName,
        body,
        has_media: hasMedia,
      })
      .catch(() => {});

    const reply = async (text: string) => {
      if (!this.sock) return;
      try {
        await this.sock.sendMessage(jid, { text }, { quoted: m as Parameters<WASocket['sendMessage']>[2] extends { quoted?: infer Q } ? Q : never });
      } catch {
        await this.sock.sendMessage(jid, { text }).catch(() => {});
      }
    };

    const enableReplies = settings.enable_bot_replies !== false && !isCatchup && !outsideWorkingHours;
    const enableOrdersReplies = settings.enable_orders_bot_replies !== false && enableReplies;
    const enableTransfersReplies = settings.enable_transfers_bot_replies !== false && enableReplies;

    // Route 1: Orders Group
    const isOrdersGroup = settings.orders_group_id
      ? jid === settings.orders_group_id
      : groupName === (settings.orders_group_name || 'طلبيات وسط الدلتا');

    if (isOrdersGroup) {
      const ctxInfo = mc.extendedTextMessage?.contextInfo;
      const quotedStanzaId = ctxInfo?.stanzaId || '';
      const quotedText =
        ctxInfo?.quotedMessage?.conversation || ctxInfo?.quotedMessage?.extendedTextMessage?.text || '';

      await handleOrderGroupMessage({
        body,
        sender,
        contactName,
        groupId: jid,
        groupName,
        msgId,
        messageTsIso,
        messageDate,
        messageTime,
        quotedStanzaId,
        quotedText,
        isHistory,
        enableOrdersReplies,
        settings,
        reply,
      });
      return;
    }

    // Attach recently sent bare receipt image (within 5 min) if text arrived separately
    let effectiveMedia = mediaPayload;
    if (!effectiveMedia && this.recentGroupMedia.has(sender)) {
      const rec = this.recentGroupMedia.get(sender)!;
      if (Date.now() - rec.timestamp <= 5 * 60 * 1000) {
        effectiveMedia = rec.payload;
        this.recentGroupMedia.delete(sender);
      }
    }

    // Route 2: Transfers Group
    if (isTransfersGroup) {
      await handleTransferGroupMessage({
        body,
        sender,
        contactName,
        groupId: jid,
        groupName,
        msgId,
        messageTsIso,
        messageDate,
        messageTime,
        hasMedia: hasMedia || Boolean(effectiveMedia),
        mediaPayload: effectiveMedia,
        isHistory,
        enableTransfersReplies,
        settings,
        reply,
      });
      return;
    }

    // Route 3: Factory Outflows Group
    if (isFactoryGroup) {
      await handleFactoryGroupMessage({
        body,
        sender,
        contactName,
        groupId: jid,
        groupName,
        msgId,
        messageTsIso,
        messageDate,
        messageTime,
        hasMedia,
        mediaPayload,
        isHistory,
        enableTransfersReplies: false,
        settings,
        reply,
      });
    }
  }

  public async triggerSilentCatchupSync(startDateStr = '') {
    const settings = await getSettings();
    let cutoffMs = Date.now() - 4 * 24 * 60 * 60 * 1000;
    if (startDateStr && /^\d{4}-\d{2}-\d{2}$/.test(startDateStr.trim())) {
      const ms = new Date(`${startDateStr.trim()}T00:00:00+02:00`).getTime();
      if (!Number.isNaN(ms)) cutoffMs = ms;
    }
    const cutoffIso = new Date(cutoffMs).toISOString();

    const groupIds = [
      settings.orders_group_id,
      settings.transfers_group_id,
      settings.factory_transfers_group_id,
    ].filter(Boolean);

    // Replay stored raw messages from Supabase
    for (const gid of groupIds) {
      const savedMsgs = await db.getMessagesByGroupSince(gid, cutoffIso);
      for (const rm of savedMsgs) {
        if (!rm.body) continue;
        const synthetic: proto.IWebMessageInfo = {
          key: { remoteJid: rm.group_id || gid, id: rm.id, participant: rm.sender, fromMe: Boolean(rm.from_me) },
          pushName: rm.sender_name || rm.sender,
          messageTimestamp: Math.floor(new Date(rm.message_ts).getTime() / 1000),
          message: { conversation: rm.body },
        };
        await this.handleBaileysMessage(synthetic, true).catch(() => {});
      }
    }

    // Request fresh history chunks from phone silently
    if (this.sock && this.status === 'CONNECTED' && typeof this.sock.fetchMessageHistory === 'function') {
      for (const gid of groupIds) {
        const latest = await db.getLatestMessageForGroup(gid);
        if (latest?.id) {
          await this.sock
            .fetchMessageHistory(
              150,
              { remoteJid: gid, fromMe: Boolean(latest.from_me), id: latest.id },
              new Date(latest.message_ts).getTime()
            )
            .catch(() => {});
        }
      }
    }

    return { success: true, message: 'تمت المزامنة الصامتة بنجاح بدون إرسال أي ردود للجروبات' };
  }

  public async logout() {
    try {
      if (this.sock) {
        await this.sock.logout().catch(() => {});
        this.sock.end(new Error('User logged out from dashboard'));
      }
    } catch {}
    if (this.clearAuthFn) await this.clearAuthFn().catch(() => {});
    this.status = 'DISCONNECTED';
    this.userProfile = null;
    this.sock = null;
    this.qrDataUrl = null;
    this.isInitializing = false;
    setTimeout(() => void this.init(), 1000);
    return { success: true, message: 'تم تسجيل الخروج ومسح الجلسة السحابية، جاري تجهيز QR جديد' };
  }

  public async restart() {
    try {
      if (this.sock) this.sock.end(new Error('User restarted bot from dashboard'));
    } catch {}
    this.sock = null;
    this.isInitializing = false;
    setTimeout(() => void this.init(), 1000);
    return { success: true, message: 'جاري إعادة تشغيل محرك البوت...' };
  }

  public async sendTestMessage(targetJid: string, text: string) {
    if (!this.sock || this.status !== 'CONNECTED') throw new Error('البوت غير متصل حالياً بواتساب');
    if (!targetJid) throw new Error('لم يتم تحديد معرف الجروب أو الرقم');
    await this.sock.sendMessage(targetJid, { text });
    return { success: true, message: 'تم إرسال الرسالة التجريبية بنجاح' };
  }
}

export const whatsappManager = new WhatsAppManager();
