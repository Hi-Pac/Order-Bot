const fs = require('fs');
const path = require('path');
const erpSync = require('./erp-sync');

const DATA_DIR = path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const TRANSFERS_FILE = path.join(DATA_DIR, 'transfers.json');
const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const GROUPS_FILE = path.join(DATA_DIR, 'groups.json');
const OUTFLOWS_FILE = path.join(DATA_DIR, 'outflows.json');
const MONTH12_OPENING_FILE = path.join(DATA_DIR, 'month12_opening.json');
const RECEIPT_AUDITS_FILE = path.join(DATA_DIR, 'receipt_audits.json');
const DELETED_MSG_IDS_FILE = path.join(DATA_DIR, 'deleted_msg_ids.json');
const RECEIPTS_DIR = path.join(DATA_DIR, 'receipts');

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
if (!fs.existsSync(RECEIPTS_DIR)) {
  fs.mkdirSync(RECEIPTS_DIR, { recursive: true });
}

function readJson(file, defaultValue = []) {
  try {
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, JSON.stringify(defaultValue, null, 2), 'utf8');
      return defaultValue;
    }
    const data = fs.readFileSync(file, 'utf8');
    return JSON.parse(data || '[]');
  } catch (err) {
    console.error(`Error reading ${file}:`, err);
    return defaultValue;
  }
}

function writeJson(file, data) {
  try {
    const tempFile = `${file}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempFile, file);
  } catch (err) {
    console.error(`Error writing ${file}:`, err);
  }
}

/**
 * Generates an informative ID based on timestamp and prefix
 * Prefix 'ORD' for orders
 */
function generateId(prefix, timestamp, existingList = []) {
  const d = timestamp ? new Date(timestamp) : new Date();
  const yy = String(d.getFullYear()).slice(-2);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');

  const baseId = `${prefix}-${yy}${mm}${dd}-${hh}${min}`;
  const existingMatches = existingList.filter(o => o.id && (o.id === baseId || o.id.startsWith(`${baseId}-`)));
  if (existingMatches.length === 0) {
    return baseId;
  }
  return `${baseId}-${String(existingMatches.length + 1).padStart(2, '0')}`;
}

function normalizeAlef(str) {
  if (!str) return '';
  return str.replace(/[إأآٱ]/g, 'ا').replace(/[ة]/g, 'ه').replace(/[ى]/g, 'ي');
}

/**
 * Smart Semantic ID Generator for Financial Operations (ERP Smart Code)
 * Format: [IN/OUT]-[METHOD]-[DDMM]-[SEQ: 001, 002...]
 * Examples:
 * IN-VF1-2311-001
 * OUT-IP-2311-002
 */
function getMethodTag(methodKey = '', methodStr = '', channel = '') {
  const combined = normalizeAlef(`${methodKey || ''} ${methodStr || ''} ${channel || ''}`.toLowerCase());
  if (combined.includes('فودافون1') || combined.includes('فودافون 1') || combined.includes('خط 1') || combined.includes('01015013929') || combined.includes('vf1')) {
    return 'VF1';
  }
  if (combined.includes('فودافون2') || combined.includes('فودافون 2') || combined.includes('خط 2') || combined.includes('01010632760') || combined.includes('vf2')) {
    return 'VF2';
  }
  if (combined.includes('انستا') || combined.includes('instapay') || combined.includes('ip')) {
    return 'IP';
  }
  if (combined.includes('بنك') || combined.includes('بنكي') || combined.includes('bnk')) {
    return 'BNK';
  }
  if (combined.includes('نقد') || combined.includes('كاش يدوي') || combined.includes('خزين') || combined.includes('csh')) {
    return 'CSH';
  }
  if (combined.includes('شيك') || combined.includes('chk')) {
    return 'CHK';
  }
  if (combined.includes('محفظ') || combined.includes('كاش') || combined.includes('wlt')) {
    return 'WLT';
  }
  return 'TRF';
}

function generateSmartFinancialId(typePrefix, methodTag, timestamp, existingList = [], messageDateStr = '') {
  let dd = '';
  let mm = '';
  if (messageDateStr && /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(messageDateStr.trim())) {
    const p = messageDateStr.trim().split('/');
    dd = p[0].padStart(2, '0');
    mm = p[1].padStart(2, '0');
  } else {
    const d = timestamp ? new Date(timestamp) : new Date();
    dd = String(d.getDate()).padStart(2, '0');
    mm = String(d.getMonth() + 1).padStart(2, '0');
  }
  const dateTag = `${dd}${mm}`; // e.g. 2211

  const dayPattern = `-${dateTag}-`;
  const dayItems = existingList.filter(item => item && item.id && item.id.includes(dayPattern));

  let seq = dayItems.length + 1;
  let candidateId = `${typePrefix}-${methodTag}-${dateTag}-${String(seq).padStart(3, '0')}`;

  while (existingList.some(item => item && item.id === candidateId)) {
    seq++;
    candidateId = `${typePrefix}-${methodTag}-${dateTag}-${String(seq).padStart(3, '0')}`;
  }

  return candidateId;
}

// Storage API
function formatEnDate(d) {
  const dateObj = d ? new Date(d) : new Date();
  if (isNaN(dateObj.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(dateObj);
  const get = t => parts.find(p => p.type === t)?.value || '';
  return `${get('day')}/${get('month')}/${get('year')}`;
}

function formatEnTime(d) {
  const dateObj = d ? new Date(d) : new Date();
  if (isNaN(dateObj.getTime())) return '';
  return dateObj.toLocaleTimeString('en-US', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
}

const storage = {
  // Config
  getConfig() {
    const defaults = {
      ordersGroupName: 'طلبيات وسط الدلتا',
      ordersGroupId: '120363321405550414@g.us',
      transfersGroupName: 'تحويلات وسط الدلتا',
      transfersGroupId: '120363381121464534@g.us',
      enableOrdersProcessing: true,
      enableOrdersBotReplies: true,
      enableTransfersProcessing: true,
      enableTransfersBotReplies: true,
      strictTransfersMode: true,
      enableOutflowsProcessing: true,
      autoExtract: true,
      enableBotReplies: true,
      enableSchedule: true,
      workStartTime: '07:30',
      workEndTime: '17:30',
      offDays: [],
      port: 3000
    };
    const saved = readJson(CONFIG_FILE, defaults);
    return { ...defaults, ...saved };
  },

  saveConfig(newConfig) {
    const current = this.getConfig();
    const updated = { ...current, ...newConfig };
    writeJson(CONFIG_FILE, updated);
    return updated;
  },

  // Groups
  getGroups() {
    return readJson(GROUPS_FILE, []);
  },

  saveGroup(group) {
    if (!group || !group.name) return;
    const groups = readJson(GROUPS_FILE, []);
    const existingIndex = groups.findIndex(g => (group.id && g.id === group.id) || g.name === group.name);
    if (existingIndex >= 0) {
      groups[existingIndex] = { ...groups[existingIndex], ...group };
    } else {
      groups.push({
        id: group.id || '',
        name: group.name,
        updatedAt: new Date().toISOString()
      });
    }
    writeJson(GROUPS_FILE, groups);
  },

  saveMultipleGroups(groupList) {
    if (!Array.isArray(groupList)) return;
    const groups = readJson(GROUPS_FILE, []);
    groupList.forEach(group => {
      if (!group || !group.name) return;
      const idx = groups.findIndex(g => (group.id && g.id === group.id) || g.name === group.name);
      if (idx >= 0) {
        groups[idx] = { ...groups[idx], ...group };
      } else {
        groups.push({
          id: group.id || '',
          name: group.name,
          updatedAt: new Date().toISOString()
        });
      }
    });
    writeJson(GROUPS_FILE, groups);
  },

  // Raw Messages
  saveMessage(msg) {
    const messages = readJson(MESSAGES_FILE, []);
    const entry = {
      id: msg.id || Date.now().toString(),
      timestamp: msg.timestamp || new Date().toISOString(),
      sender: msg.sender || '',
      senderName: msg.senderName || '',
      fromMe: Boolean(msg.fromMe),
      groupName: msg.groupName || '',
      groupId: msg.groupId || '',
      body: msg.body || '',
      hasMedia: Boolean(msg.hasMedia),
      isEdited: Boolean(msg.isEdited),
      editedAt: msg.editedAt || null,
    };

    if (entry.groupName) {
      this.saveGroup({ id: entry.groupId, name: entry.groupName });
    }

    const existingIdx = messages.findIndex(m => m.id === entry.id);
    if (existingIdx >= 0) {
      messages[existingIdx] = {
        ...messages[existingIdx],
        ...entry,
      };
    } else {
      messages.push(entry);
    }

    // Always keep messages sorted newest-first so historical syncs never evict recent messages
    messages.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());
    if (messages.length > 5000) messages.length = 5000;
    writeJson(MESSAGES_FILE, messages);
    return entry;
  },

  getLatestMessageForGroup(groupId) {
    if (!groupId) return null;
    const messages = readJson(MESSAGES_FILE, []);
    return messages.find(m => m.groupId === groupId && m.id) || null;
  },

  getMessagesByGroupSince(groupId, sinceIso) {
    const messages = readJson(MESSAGES_FILE, []);
    const sinceMs = sinceIso ? new Date(sinceIso).getTime() : 0;
    return messages
      .filter(m => (!groupId || m.groupId === groupId) && new Date(m.timestamp || 0).getTime() >= sinceMs)
      .sort((a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime());
  },

  getMessages(limit = 100) {
    const messages = readJson(MESSAGES_FILE, []);
    return messages.slice(0, limit);
  },

  // ==========================================
  // SECTION 1: ORDERS (جروب طلبيات وسط الدلتا)
  // ==========================================
  getOrders() {
    return readJson(ORDERS_FILE, []);
  },

  findExistingOrder(rawPart1, phone, customerName, msgTimestamp, part1MessageId = '', part2MessageId = '') {
    const orders = this.getOrders();
    if (part1MessageId) {
      const byP1 = orders.find(o => o.part1MessageId && o.part1MessageId === part1MessageId);
      if (byP1) return byP1;
    }
    if (part2MessageId) {
      const byP2 = orders.find(o => o.part2MessageId && o.part2MessageId === part2MessageId);
      if (byP2) return byP2;
    }
    if (!msgTimestamp) return null;
    const targetDate = new Date(msgTimestamp);
    const targetTime = targetDate.getTime();
    const targetDay = `${targetDate.getFullYear()}-${targetDate.getMonth()}-${targetDate.getDate()}`;
    return orders.find(o => {
      const oDate = new Date(o.messageTimestamp || o.createdAt);
      const oTime = oDate.getTime();
      const oDay = `${oDate.getFullYear()}-${oDate.getMonth()}-${oDate.getDate()}`;
      const diff = Math.abs(oTime - targetTime);

      // Same rawPart1 on the same day is ALWAYS the same order (prevents -02 history/burst duplicates)
      if (rawPart1 && o.rawPart1 && oDay === targetDay && o.rawPart1.trim() === rawPart1.trim()) return true;

      // If new message starts with "تعديل" on the same day for the same customer or phone, update existing order instead of duplicating
      if (rawPart1 && /^\s*(?:تعديل|تحديث|تغيير)(?=\s|$|[:/\-])/i.test(rawPart1) && oDay === targetDay) {
        const samePhone = phone && o.phone && o.phone === phone;
        const normNew = normalizeAlef((customerName || '').trim().toLowerCase());
        const normOld = normalizeAlef((o.customerName || '').trim().toLowerCase());
        const sameCust = normNew && normOld && (normNew === normOld || normNew.includes(normOld) || normOld.includes(normNew));
        if (samePhone || sameCust) return true;
      }

      // Only consider phone+name match if within 10 minutes (part 1 & part 2)
      if (diff <= 10 * 60 * 1000 && phone && o.phone && o.phone === phone && customerName && o.customerName === customerName) return true;
      return false;
    });
  },

  saveOrder(order) {
    const msgTimestamp = order.messageTimestamp || order.createdAt || new Date().toISOString();
    const existing = this.findExistingOrder(
      order.rawPart1,
      order.phone,
      order.customerName,
      msgTimestamp,
      order.part1MessageId,
      order.part2MessageId
    );
    if (existing) {
      const preservedStatus = (existing.status === 'تم التسليم' || existing.status === 'ملغي')
        ? existing.status
        : (order.status || existing.status);
      return this.updateOrder(existing.id, { ...order, status: preservedStatus });
    }

    const orders = readJson(ORDERS_FILE, []);
    const d = new Date(msgTimestamp);

    const newOrder = {
      id: order.id || generateId('ORD', msgTimestamp, orders),
      createdAt: order.createdAt || d.toISOString(),
      updatedAt: new Date().toISOString(),
      messageTimestamp: d.toISOString(),
      messageDate: order.messageDate || formatEnDate(d),
      messageTime: order.messageTime || formatEnTime(d),
      isEdited: Boolean(order.isEdited),
      editedAt: order.editedAt || null,
      editHistory: order.editHistory || [],
      status: order.status || 'قيد التشغيل',
      sender: order.sender || '',
      senderName: order.senderName || '',
      groupName: order.groupName || 'طلبيات وسط الدلتا',
      groupId: order.groupId || '',
      customerName: order.customerName || order.shopName || '',
      shopName: order.shopName || '',
      phone: order.phone || '',
      address: order.address || '',
      orderDate: order.orderDate || '',
      items: order.items || [],
      weight: order.weight || '',
      texture: order.texture || '',
      gifts: order.gifts || [],
      shippingNotes: order.shippingNotes || [],
      notes: order.notes || [],
      collectionAmount: order.collectionAmount || 0,
      rawPart1: order.rawPart1 || '',
      rawPart2: order.rawPart2 || '',
      part1MessageId: order.part1MessageId || '',
      part2MessageId: order.part2MessageId || '',
      isComplete: Boolean(order.isComplete),
    };

    orders.unshift(newOrder);
    writeJson(ORDERS_FILE, orders);
    return newOrder;
  },

  updateOrder(id, patch) {
    const orders = readJson(ORDERS_FILE, []);
    const index = orders.findIndex(o => o.id === id);
    if (index === -1) return null;

    orders[index] = {
      ...orders[index],
      ...patch,
      updatedAt: new Date().toISOString()
    };
    writeJson(ORDERS_FILE, orders);
    return orders[index];
  },

  markMessageIdsDeleted(ids = []) {
    const clean = ids.map(x => String(x || '').trim()).filter(Boolean);
    if (!clean.length) return;
    const existing = readJson(DELETED_MSG_IDS_FILE, []);
    const set = new Set(existing);
    clean.forEach(id => set.add(id));
    const arr = Array.from(set);
    if (arr.length > 5000) arr.splice(0, arr.length - 5000);
    writeJson(DELETED_MSG_IDS_FILE, arr);
  },

  isDeletedMessageId(msgId) {
    if (!msgId) return false;
    const existing = readJson(DELETED_MSG_IDS_FILE, []);
    return existing.includes(String(msgId).trim());
  },

  deleteOrder(id) {
    let orders = readJson(ORDERS_FILE, []);
    const target = orders.find(o => o.id === id);
    if (target) {
      this.markMessageIdsDeleted([target.part1MessageId, target.part2MessageId]);
    }
    orders = orders.filter(o => o.id !== id);
    writeJson(ORDERS_FILE, orders);
    return true;
  },

  findPendingOrderBySender(sender, refTimestamp = null) {
    const orders = readJson(ORDERS_FILE, []);
    const refMs = refTimestamp ? new Date(refTimestamp).getTime() : Date.now();
    const windowMs = 45 * 60 * 1000;

    return orders.find(o => {
      if (o.sender !== sender) return false;
      if (o.isComplete) return false;
      const orderTime = new Date(o.messageTimestamp || o.createdAt).getTime();
      return orderTime <= refMs && (refMs - orderTime) <= windowMs;
    });
  },

  findOrderByMessageId(messageId) {
    if (!messageId) return null;
    const orders = readJson(ORDERS_FILE, []);
    return orders.find(o => o.part1MessageId === messageId || o.part2MessageId === messageId) || null;
  },

  findRecentOrderBySender(sender) {
    const orders = readJson(ORDERS_FILE, []);
    const oneHourAgo = Date.now() - 60 * 60 * 1000;

    return orders.find(o => {
      if (o.sender !== sender) return false;
      const orderTime = new Date(o.createdAt).getTime();
      return orderTime >= oneHourAgo;
    });
  },

  getOrderStats() {
    const orders = readJson(ORDERS_FILE, []);
    const totalOrders = orders.length;
    const totalCollection = orders.reduce((sum, o) => sum + (Number(o.collectionAmount) || 0), 0);
    
    const byStatus = { 'جديد': 0, 'قيد التنفيذ': 0, 'تم التحصيل': 0, 'ملغي': 0 };
    let totalBags = 0;
    const codesCount = {};

    orders.forEach(o => {
      byStatus[o.status] = (byStatus[o.status] || 0) + 1;
      if (Array.isArray(o.items)) {
        o.items.forEach(it => {
          if (it.quantity) totalBags += it.quantity;
          if (it.description) {
            codesCount[it.description] = (codesCount[it.description] || 0) + (it.quantity || 1);
          }
        });
      }
    });

    return {
      totalOrders,
      totalCollection,
      totalBags,
      byStatus,
      topCodes: Object.entries(codesCount)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([code, count]) => ({ code, count }))
    };
  },

  // ============================================
  // SECTION 2: TRANSFERS (جروب تحويلات وسط الدلتا)
  // ============================================
  getTransfers() {
    return readJson(TRANSFERS_FILE, []);
  },

  findTransferByMessageId(messageId) {
    if (!messageId) return null;
    const transfers = this.getTransfers();
    return transfers.find(t => t.whatsappMsgId && t.whatsappMsgId === messageId) || null;
  },

  findExistingTransfer(rawText, customerName, amount, msgTimestamp, whatsappMsgId = '') {
    const transfers = this.getTransfers();
    if (whatsappMsgId) {
      const byId = transfers.find(t => t.whatsappMsgId && t.whatsappMsgId === whatsappMsgId);
      if (byId) return byId;
    }
    if (!msgTimestamp) return null;
    const targetTime = new Date(msgTimestamp).getTime();
    return transfers.find(t => {
      const tTime = new Date(t.messageTimestamp || t.createdAt).getTime();
      const diff = Math.abs(tTime - targetTime);
      // Only consider same transfer if within 3 minutes of each other
      if (diff > 3 * 60 * 1000) return false;

      if (rawText && t.rawText && t.rawText.trim() === rawText.trim()) return true;
      if (customerName && t.customerName === customerName && amount && Number(t.amount) === Number(amount)) return true;
      return false;
    });
  },

  saveTransfer(trf) {
    const msgTimestamp = trf.messageTimestamp || trf.createdAt || new Date().toISOString();
    const existing = this.findExistingTransfer(trf.rawText, trf.customerName, trf.amount, msgTimestamp, trf.whatsappMsgId);
    if (existing) {
      return this.updateTransfer(existing.id, trf);
    }

    const transfers = readJson(TRANSFERS_FILE, []);
    const d = new Date(msgTimestamp);

    // Normalize DD/MM/YYYY date
    let normDate = trf.messageDate;
    if (!normDate || !/^\d{2}\/\d{2}\/\d{4}$/.test(normDate)) {
      const day = String(d.getDate()).padStart(2, '0');
      const month = String(d.getMonth() + 1).padStart(2, '0');
      const year = d.getFullYear();
      normDate = `${day}/${month}/${year}`;
    }

    const typePrefix = trf.isOutflow ? 'OUT' : 'IN';
    const methodTag = getMethodTag(trf.methodKey, trf.method, trf.channel);
    const smartId = generateSmartFinancialId(typePrefix, methodTag, msgTimestamp, transfers, normDate);

    // Clean method display (remove InstaPay)
    let cleanMethod = trf.method || 'فودافون كاش';
    if (cleanMethod.includes('انستا') || cleanMethod.includes('InstaPay')) {
      cleanMethod = 'إنستاباي';
    }

    const newTransfer = {
      id: trf.id || smartId,
      createdAt: trf.createdAt || d.toISOString(),
      updatedAt: new Date().toISOString(),
      messageTimestamp: d.toISOString(),
      messageDate: normDate,
      messageTime: trf.messageTime || d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }),
      isEdited: Boolean(trf.isEdited),
      editedAt: trf.editedAt || null,
      editHistory: trf.editHistory || [],
      status: trf.status || 'معتمد', // معتمد, قيد المراجعة, مرفوض
      needsReview: Boolean(trf.needsReview),
      sender: trf.sender || '',
      senderName: trf.senderName || '',
      groupName: trf.groupName || 'تحويلات وسط الدلتا',
      groupId: trf.groupId || '',
      customerName: (trf.customerName || '').replace(/^<image omitted>\s*/i, '').trim(),
      amount: Number(trf.amount) || 0,
      method: cleanMethod,
      recipient: trf.recipient || 'أ/ محمد أبو العز',
      accountType: trf.accountType || 'فرع',
      channel: trf.channel || '',
      purpose: trf.purpose || '',
      rawText: trf.rawText || '',
      whatsappMsgId: trf.whatsappMsgId || '',
      hasMedia: Boolean(trf.hasMedia),
      notes: trf.notes || []
    };

    transfers.unshift(newTransfer);
    writeJson(TRANSFERS_FILE, transfers);
    return newTransfer;
  },

  updateTransfer(id, patch) {
    const transfers = readJson(TRANSFERS_FILE, []);
    const index = transfers.findIndex(t => t.id === id);
    if (index === -1) return null;

    transfers[index] = {
      ...transfers[index],
      ...patch,
      updatedAt: new Date().toISOString()
    };
    writeJson(TRANSFERS_FILE, transfers);
    return transfers[index];
  },

  deleteTransfer(id) {
    let transfers = readJson(TRANSFERS_FILE, []);
    const target = transfers.find(t => t.id === id);
    if (target) {
      this.markMessageIdsDeleted([target.whatsappMsgId]);
    }
    transfers = transfers.filter(t => t.id !== id);
    writeJson(TRANSFERS_FILE, transfers);
    return true;
  },

  findRecentTransferBySender(sender) {
    const transfers = readJson(TRANSFERS_FILE, []);
    const oneHourAgo = Date.now() - 60 * 60 * 1000;

    return transfers.find(t => {
      if (t.sender !== sender) return false;
      const tTime = new Date(t.createdAt).getTime();
      return tTime >= oneHourAgo;
    });
  },

  getTransferStats() {
    const transfers = readJson(TRANSFERS_FILE, []);
    const totalCount = transfers.length;
    const totalAmount = transfers.reduce((sum, t) => sum + (Number(t.amount) || 0), 0);

    const byMethod = {};
    const byRecipient = {};
    const byPurpose = {};

    transfers.forEach(t => {
      const m = t.method || 'أخرى';
      byMethod[m] = (byMethod[m] || 0) + (t.amount || 0);

      const r = t.recipient || 'غير محدد';
      byRecipient[r] = (byRecipient[r] || 0) + (t.amount || 0);

      const p = t.purpose || 'غير محدد';
      byPurpose[p] = (byPurpose[p] || 0) + 1;
    });

    return {
      totalCount,
      totalAmount,
      byMethod,
      byRecipient,
      byPurpose
    };
  },

  // ============================================
  // SECTION 3: SMART RECONCILIATION (المطابقة والتسوية)
  // ============================================
  snapshotMonth12OpeningFromERP() {
    const cache = erpSync.getCache();
    const customers = cache.customers || [];
    const balances = {};
    customers.forEach(c => {
      balances[c.id] = {
        id: c.id,
        name: c.name,
        phone: c.phone || '',
        openingBalance: Number(c.current_balance) || 0
      };
    });
    const snapshot = {
      lockedAt: new Date().toISOString(),
      periodStart: '2026-12-01',
      erpLastSyncAt: cache.lastSyncAt || null,
      balances
    };
    writeJson(MONTH12_OPENING_FILE, snapshot);
    return snapshot;
  },

  getMonth12Opening() {
    if (!fs.existsSync(MONTH12_OPENING_FILE)) {
      return this.snapshotMonth12OpeningFromERP();
    }
    return readJson(MONTH12_OPENING_FILE, { lockedAt: null, periodStart: '2026-12-01', balances: {} });
  },

  getReconciliation(period = 'december') {
    const allOrders = this.getOrders();
    const allTransfers = this.getTransfers();
    const cache = erpSync.getCache();
    const erpCustomers = cache.customers || [];
    const openingSnapshot = this.getMonth12Opening();
    const openingBalances = openingSnapshot.balances || {};

    const decStartMs = new Date('2026-12-01T00:00:00+02:00').getTime();
    const novStartMs = new Date('2026-11-01T00:00:00+02:00').getTime();

    const orders = allOrders.filter(o => {
      if (o.status === 'ملغي') return false;
      const ts = new Date(o.messageTimestamp || o.createdAt || 0).getTime();
      if (period === 'december') return ts >= decStartMs;
      return ts >= novStartMs && ts < decStartMs;
    });

    const transfers = allTransfers.filter(t => {
      const ts = new Date(t.messageTimestamp || t.createdAt || 0).getTime();
      if (period === 'december') return ts >= decStartMs;
      return ts >= novStartMs && ts < decStartMs;
    });

    const customerMap = new Map();

    // Helper: resolve a Bot customer name/phone to a unified key (ERP ID if matched, otherwise normalized name)
    const resolveCustomerKey = (rawName, rawPhone = '') => {
      const erpMatch = erpSync.findMatchingCustomer(rawName, rawPhone);
      if (erpMatch) {
        return {
          key: `erp:${erpMatch.id}`,
          erpId: erpMatch.id,
          displayName: erpMatch.name,
          phone: erpMatch.phone || rawPhone || '',
          erpCurrentBalance: Number(erpMatch.current_balance) || 0,
          openingBalance: period === 'december'
            ? (openingBalances[erpMatch.id] !== undefined ? Number(openingBalances[erpMatch.id].openingBalance) : (Number(erpMatch.current_balance) || 0))
            : 0,
          isErpLinked: true
        };
      }
      const norm = erpSync.normalizeArabicName(rawName);
      if (!norm) return null;
      return {
        key: `bot:${norm}`,
        erpId: null,
        displayName: rawName,
        phone: rawPhone || '',
        erpCurrentBalance: null,
        openingBalance: 0,
        isErpLinked: false
      };
    };

    const ensureEntry = (meta) => {
      if (!customerMap.has(meta.key)) {
        customerMap.set(meta.key, {
          key: meta.key,
          erpId: meta.erpId,
          name: meta.displayName,
          phone: meta.phone,
          isErpLinked: meta.isErpLinked,
          openingBalance: meta.openingBalance,
          erpCurrentBalance: meta.erpCurrentBalance,
          ordersTotal: 0,
          ordersCount: 0,
          transfersTotal: 0,
          transfersCount: 0,
        });
      }
      return customerMap.get(meta.key);
    };

    // 1. In December mode, pre-seed all ERP customers who have non-zero Opening Debt or non-zero Current Balance
    if (period === 'december') {
      erpCustomers.forEach(c => {
        const openBal = openingBalances[c.id] !== undefined
          ? Number(openingBalances[c.id].openingBalance) || 0
          : (Number(c.current_balance) || 0);
        const curBal = Number(c.current_balance) || 0;
        if (Math.abs(openBal) > 0.01 || Math.abs(curBal) > 0.01) {
          ensureEntry({
            key: `erp:${c.id}`,
            erpId: c.id,
            displayName: c.name,
            phone: c.phone || '',
            erpCurrentBalance: curBal,
            openingBalance: openBal,
            isErpLinked: true
          });
        }
      });
    }

    // 2. Accumulate Bot Orders
    orders.forEach(o => {
      const meta = resolveCustomerKey(o.customerName, o.phone);
      if (!meta) return;
      const entry = ensureEntry(meta);
      if (!entry.phone && o.phone) entry.phone = o.phone;
      entry.ordersTotal += (Number(o.collectionAmount) || 0);
      entry.ordersCount++;
    });

    // 3. Accumulate Bot Transfers
    transfers.forEach(t => {
      const meta = resolveCustomerKey(t.customerName, '');
      if (!meta) return;
      const entry = ensureEntry(meta);
      entry.transfersTotal += (Number(t.amount) || 0);
      entry.transfersCount++;
    });

    const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;

    let totalOpeningDebt = 0;
    let totalOrders = 0;
    let totalTransfers = 0;
    let totalNetDebt = 0;
    let debtorsCount = 0;
    let settledCount = 0;
    let creditCount = 0;

    const rows = Array.from(customerMap.values()).map(c => {
      const opening = round2(c.openingBalance || 0);
      const ordTot = round2(c.ordersTotal || 0);
      const trfTot = round2(c.transfersTotal || 0);
      // Net debt = Opening Debt + New Orders - New Transfers (positive = customer owes money)
      const netBalance = round2(opening + ordTot - trfTot);

      let status = 'مطابق ومسدد';
      if (netBalance > 0.5) {
        status = (trfTot === 0 && opening === 0 && ordTot > 0) ? 'غير مسدد' : 'متبقي عليه مبلغ';
        debtorsCount++;
      } else if (netBalance < -0.5) {
        status = 'رصيد زائد / دفعة مقدمة';
        creditCount++;
      } else {
        settledCount++;
      }

      totalOpeningDebt = round2(totalOpeningDebt + opening);
      totalOrders = round2(totalOrders + ordTot);
      totalTransfers = round2(totalTransfers + trfTot);
      totalNetDebt = round2(totalNetDebt + netBalance);

      return {
        ...c,
        openingBalance: opening,
        ordersTotal: ordTot,
        transfersTotal: trfTot,
        netBalance,
        difference: -netBalance,
        status
      };
    });

    // Sort: highest net debt first
    rows.sort((a, b) => b.netBalance - a.netBalance);

    return {
      period,
      summary: {
        customersCount: rows.length,
        debtorsCount,
        settledCount,
        creditCount,
        totalOpeningDebt,
        totalOrders,
        totalTransfers,
        totalNetDebt,
        lockedAt: openingSnapshot.lockedAt,
        erpLastSyncAt: cache.lastSyncAt
      },
      rows
    };
  },

  // ============================================
  // SECTION 4: OUTFLOWS & EXPENSES (المنصرف والإكراميات)
  // ============================================
  getOutflows() {
    return readJson(OUTFLOWS_FILE, []);
  },

  findOutflowByMessageId(messageId) {
    if (!messageId) return null;
    const outflows = this.getOutflows();
    return outflows.find(o => o.whatsappMsgId && o.whatsappMsgId === messageId) || null;
  },

  saveOutflow(data) {
    const outflows = this.getOutflows();
    if (data.whatsappMsgId) {
      const byId = outflows.find(o => o.whatsappMsgId && o.whatsappMsgId === data.whatsappMsgId);
      if (byId) return byId;
    }
    const methodTag = getMethodTag(data.methodKey, data.type || data.method, data.channel);
    const id = data.id || generateSmartFinancialId('OUT', methodTag, data.timestamp, outflows, data.date || '');
    const newRecord = {
      id,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      timestamp: data.timestamp || new Date().toISOString(),
      date: data.date || formatEnDate(data.timestamp || new Date()),
      time: data.time || formatEnTime(data.timestamp || new Date()),
      type: data.type || 'إكرامية سائق / مندوب',
      beneficiary: data.beneficiary || '-',
      amount: Number(data.amount) || 0,
      method: data.method || '',
      methodKey: data.methodKey || '',
      channel: data.channel || 'محفظة كاش المكتب (01015013929 / 01010632760)',
      sender: data.sender || 'إدخال يدوي',
      whatsappMsgId: data.whatsappMsgId || '',
      hasReceipt: Boolean(data.hasReceipt),
      notes: data.notes || ''
    };
    outflows.unshift(newRecord);
    writeJson(OUTFLOWS_FILE, outflows);
    return newRecord;
  },

  updateOutflow(id, updates) {
    const outflows = this.getOutflows();
    const idx = outflows.findIndex(o => o.id === id);
    if (idx === -1) return null;
    outflows[idx] = {
      ...outflows[idx],
      ...updates,
      amount: updates.amount !== undefined ? Number(updates.amount) : outflows[idx].amount,
      updatedAt: new Date().toISOString()
    };
    writeJson(OUTFLOWS_FILE, outflows);
    return outflows[idx];
  },

  deleteOutflow(id) {
    let outflows = this.getOutflows();
    const target = outflows.find(o => o.id === id);
    if (target) {
      const ids = [target.whatsappMsgId];
      // Also find matching raw message in messages.json in case legacy record lacked whatsappMsgId
      const tMs = new Date(target.timestamp || 0).getTime();
      if (tMs) {
        const msgs = readJson(MESSAGES_FILE, []);
        msgs.forEach(m => {
          const mMs = new Date(m.timestamp || 0).getTime();
          if (Math.abs(mMs - tMs) <= 2 * 60 * 1000 && m.body && (m.body.includes(String(target.amount)) || (target.notes && m.body.includes(target.notes.slice(0, 15))))) {
            ids.push(m.id);
          }
        });
      }
      this.markMessageIdsDeleted(ids);
    }
    outflows = outflows.filter(o => o.id !== id);
    writeJson(OUTFLOWS_FILE, outflows);
    return true;
  },

  getOutflowStats() {
    const outflows = this.getOutflows();
    const totalCount = outflows.length;
    const totalAmount = outflows.reduce((s, o) => s + (Number(o.amount) || 0), 0);
    let factoryTransfers = 0;
    let driverTips = 0;
    let others = 0;

    outflows.forEach(o => {
      const amt = Number(o.amount) || 0;
      if (o.type && o.type.includes('مصنع')) factoryTransfers += amt;
      else if (o.type && (o.type.includes('إكرامية') || o.type.includes('اكرامية') || o.type.includes('سائق'))) driverTips += amt;
      else others += amt;
    });

    return {
      totalCount,
      totalAmount,
      factoryTransfers,
      driverTips,
      others
    };
  },

  // ============================================
  // SECTION 5: RECEIPT VISION AUDITS (تدقيق الإيصالات)
  // ============================================
  getReceiptsDir() {
    return RECEIPTS_DIR;
  },

  saveReceiptImage(msgId, buffer, mimeType = 'image/jpeg') {
    if (!buffer || !buffer.length) return '';
    const m = String(mimeType || '').toLowerCase();
    const ext = m.includes('pdf') ? 'pdf' : (m.includes('png') ? 'png' : (m.includes('webp') ? 'webp' : 'jpg'));
    const safeName = `${String(msgId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '')}.${ext}`;
    const fullPath = path.join(RECEIPTS_DIR, safeName);
    fs.writeFileSync(fullPath, buffer);
    return safeName;
  },

  getReceiptAudits() {
    return readJson(RECEIPT_AUDITS_FILE, []);
  },

  findReceiptAuditByRef(referenceNumber) {
    const clean = String(referenceNumber || '').trim();
    if (!clean || clean.length < 5) return null;
    const list = this.getReceiptAudits();
    return list.find(a => a.vision?.referenceNumber && String(a.vision.referenceNumber).trim() === clean) || null;
  },

  saveReceiptAudit(audit) {
    const list = this.getReceiptAudits();
    const entry = {
      id: audit.id || `RCP-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      whatsappMsgId: audit.whatsappMsgId || '',
      linkedRecordId: audit.linkedRecordId || '',
      linkedRecordType: audit.linkedRecordType || '', // transfer | outflow | bare_image
      date: audit.date || formatEnDate(new Date()),
      time: audit.time || formatEnTime(new Date()),
      senderName: audit.senderName || '',
      imageFile: audit.imageFile || '',
      textData: audit.textData || {},
      vision: audit.vision || {},
      auditStatus: audit.auditStatus || 'pending', // matched | mismatch | duplicate | bare_extracted | review
      issues: audit.issues || [],
      resolved: Boolean(audit.resolved),
      resolvedNote: audit.resolvedNote || ''
    };
    const existingIdx = entry.whatsappMsgId ? list.findIndex(x => x.whatsappMsgId === entry.whatsappMsgId) : -1;
    if (existingIdx >= 0) {
      list[existingIdx] = { ...list[existingIdx], ...entry, updatedAt: new Date().toISOString() };
    } else {
      list.unshift(entry);
    }
    if (list.length > 2000) list.length = 2000;
    writeJson(RECEIPT_AUDITS_FILE, list);
    return entry;
  },

  updateReceiptAudit(id, patch) {
    const list = this.getReceiptAudits();
    const idx = list.findIndex(a => a.id === id);
    if (idx === -1) return null;
    list[idx] = { ...list[idx], ...patch, updatedAt: new Date().toISOString() };
    writeJson(RECEIPT_AUDITS_FILE, list);
    return list[idx];
  }
};

module.exports = storage;
