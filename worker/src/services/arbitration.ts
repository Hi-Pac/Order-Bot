import { cleanCustomerForMatch, loadErpCache, syncFromERP } from '../lib/erp-client';
import { getSettings, saveSettings } from '../lib/supabase';
import { formatCairoTime, normalizeArabicName } from '../parsers/normalize';
import { db } from '../repositories/db';
import { mergeDistributorSubCustomers } from './distributors';
import {
  ArbitrationDecisionRecord,
  ArbitrationDomain,
  ArbitrationFaultSource,
  ArbitrationScorecard,
  ArbitrationVerdict,
  StaffErrorMetric,
} from '../types/models';

export interface ArbitrationActor {
  name: string;
  email: string;
  role: string;
  source: 'erp' | 'bot';
}

export type LearnRuleKind =
  | 'alias'
  | 'distributor'
  | 'free_keyword'
  | 'tolerance'
  | 'ignore_counterparty'
  | 'customer_exempt'
  | 'ignore_status_only'
  | 'auto';

export interface TeachBotInput {
  type?: LearnRuleKind;
  note?: string;
  botCustomerRaw?: string;
  erpCustomerName?: string;
  erpCustomerId?: string | null;
  customerName?: string;
  distributorName?: string;
  keyword?: string;
  counterpartyName?: string;
  toleranceEgp?: number;
  botAmount?: number | null;
  erpAmount?: number | null;
  auditKey?: string;
  dismissAfter?: boolean;
}

export interface DetectedLearningPlan {
  kind: Exclude<LearnRuleKind, 'auto'> | 'note';
  botName?: string;
  erpName?: string;
  distributorName?: string;
  keyword?: string;
  counterpartyName?: string;
  toleranceEgp?: number;
  summary: string;
}

export interface ArbitrateInput {
  auditKey: string;
  domain: ArbitrationDomain;
  discrepancyType: string;
  verdict: ArbitrationVerdict;
  action?: 'sync_amount' | 'sync_channel' | 'cancel_bot' | 'save_alias' | 'erp_corrected' | 'resolve_only';
  customerName?: string;
  botCustomerRaw?: string;
  erpCustomerName?: string;
  erpCustomerId?: string | null;
  botId?: string;
  erpId?: string;
  botAmount?: number | null;
  erpAmount?: number | null;
  erpStatus?: string;
  erpMethod?: string;
  responsibleStaff?: string;
  note?: string;
  refreshErpAfter?: boolean;
  learnRule?: {
    enabled?: boolean;
    type?: LearnRuleKind;
    keyword?: string;
    distributorName?: string;
    counterpartyName?: string;
    toleranceEgp?: number;
  };
}

function round1(n: number): number {
  return Math.round((Number(n) || 0) * 10) / 10;
}

/**
 * Pure computation of the Dual-Control Accuracy & Accountability Scorecard.
 * Combines live cross-audit match ratios with historical manager arbitration verdicts.
 */
export function computeArbitrationScorecard(
  decisions: ArbitrationDecisionRecord[],
  auditCounts?: {
    orders?: Record<string, number>;
    transfers?: Record<string, number>;
    outflows?: Record<string, number>;
  }
): ArbitrationScorecard {
  const sumDomain = (counts?: Record<string, number>) => {
    if (!counts) return { matched: 0, discrepancies: 0 };
    const matched = Number(counts.matched) || 0;
    if (typeof counts.unresolvedIssues === 'number') {
      return { matched, discrepancies: Math.max(0, counts.unresolvedIssues) };
    }
    const total = Number(counts.total) || 0;
    const resolved = Number(counts.resolved) || 0;
    const discrepancies = Math.max(0, total - matched - resolved);
    return { matched, discrepancies };
  };

  const o = sumDomain(auditCounts?.orders);
  const t = sumDomain(auditCounts?.transfers);
  const out = sumDomain(auditCounts?.outflows);

  const totalMatched = o.matched + t.matched + out.matched;
  const totalDiscrepancies = o.discrepancies + t.discrepancies + out.discrepancies;
  const totalChecked = totalMatched + totalDiscrepancies;
  const matchRatePct = totalChecked > 0 ? round1((totalMatched / totalChecked) * 100) : 100;

  let erpWinsCount = 0;
  let botWinsCount = 0;
  let justifiedCount = 0;
  const staffMap = new Map<string, StaffErrorMetric>();

  for (const d of decisions || []) {
    if (d.verdict === 'erp_wins') erpWinsCount++;
    else if (d.verdict === 'bot_wins') botWinsCount++;
    else justifiedCount++;

    if (d.faultSource === 'erp') {
      const staff = (d.responsibleStaff || '').trim() || 'غير محدد (الـ ERP)';
      const cur = staffMap.get(staff) || {
        staffName: staff,
        totalErrors: 0,
        missingInErp: 0,
        missingInBot: 0,
        amountMismatch: 0,
        channelMismatch: 0,
        other: 0,
      };
      cur.totalErrors++;
      if (d.discrepancyType === 'missing_in_erp') cur.missingInErp++;
      else if (d.discrepancyType === 'missing_in_bot') cur.missingInBot++;
      else if (d.discrepancyType === 'amount_mismatch') cur.amountMismatch++;
      else if (d.discrepancyType === 'channel_mismatch') cur.channelMismatch++;
      else cur.other++;
      staffMap.set(staff, cur);
    }
  }

  const totalArbitrated = (decisions || []).length;
  // Denominator for each system's accuracy: all matched records + confirmed faults against that system
  const erpBase = Math.max(totalMatched + botWinsCount, totalArbitrated, 1);
  const botBase = Math.max(totalMatched + erpWinsCount, totalArbitrated, 1);
  const erpAccuracyPct = round1(((erpBase - botWinsCount) / erpBase) * 100);
  const botAccuracyPct = round1(((botBase - erpWinsCount) / botBase) * 100);

  const staffErrorBreakdown = Array.from(staffMap.values()).sort((a, b) => b.totalErrors - a.totalErrors);

  return {
    totalMatched,
    totalDiscrepancies,
    matchRatePct,
    totalArbitrated,
    erpWinsCount,
    botWinsCount,
    justifiedCount,
    erpAccuracyPct,
    botAccuracyPct,
    staffErrorBreakdown,
  };
}

/**
 * Executes a Manager Arbitration decision ("كلام الصح يمشي على التاني"):
 * - erp_wins: Automatically corrects the Order-Bot record to match ERP (or saves alias / cancels bot record)
 * - bot_wins: Records that the ERP record was corrected by the manager and logs ERP staff fault attribution
 * - justified_exception: Closes the discrepancy with a permanent reason (no fault)
 */
export async function executeArbitrationDecision(
  input: ArbitrateInput,
  actor: ArbitrationActor
): Promise<{
  success: boolean;
  decision: ArbitrationDecisionRecord;
  actionSummary: string;
  learnedRuleSummary?: string;
}> {
  const auditKey = String(input.auditKey || '').trim();
  if (!auditKey) {
    throw new Error('auditKey مطلوب لإتمام قرار التحكيم');
  }

  const verdict = input.verdict;
  const domain = input.domain;
  const botId = String(input.botId || '').trim();
  const erpId = String(input.erpId || '').trim();
  const nowIso = new Date().toISOString();
  const editTimeAr = formatCairoTime(new Date());

  let faultSource: ArbitrationFaultSource = 'none';
  let actionTaken = input.action || 'resolve_only';
  let actionSummary = '';

  if (verdict === 'erp_wins') {
    faultSource = 'bot';

    if (actionTaken === 'save_alias' && input.botCustomerRaw && input.erpCustomerName) {
      const norm = normalizeArabicName(input.botCustomerRaw);
      if (norm) {
        await db.saveAuditAlias(norm, {
          erpId: input.erpCustomerId || null,
          erpName: input.erpCustomerName,
          rawBotName: input.botCustomerRaw,
          createdAt: nowIso,
        });
        actionSummary = `تم حفظ الاسم المستعار "${input.botCustomerRaw}" ↔ "${input.erpCustomerName}"`;
      }
    } else if (botId && botId !== '-' && !botId.includes(' + ')) {
      if (domain === 'order') {
        const existing = await db.getOrderById(botId);
        if (existing) {
          const history = [
            ...(existing.edit_history || []),
            { time: editTimeAr, new: `[تحكيم مدير: الـ ERP صح] ${input.note || ''}`.trim() },
          ];
          if (actionTaken === 'cancel_bot') {
            await db.updateOrder(botId, {
              status: 'ملغي',
              is_edited: true,
              edited_at: editTimeAr,
              edit_history: history,
            });
            actionSummary = `تم إلغاء الطلبية ${botId} في البوت لمطابقة الـ ERP`;
          } else {
            const patch: Record<string, unknown> = {
              is_edited: true,
              edited_at: editTimeAr,
              edit_history: history,
            };
            if (typeof input.erpAmount === 'number' && input.erpAmount >= 0) {
              patch.collection_amount = input.erpAmount;
              patch.is_complete = true;
            }
            if (input.erpStatus === 'تم التسليم' || input.erpStatus === 'قيد التشغيل' || input.erpStatus === 'ملغي') {
              patch.status = input.erpStatus;
            }
            await db.updateOrder(botId, patch);
            actionSummary = `تم تعديل الطلبية ${botId} في البوت لتطابق الـ ERP (${input.erpAmount ?? existing.collection_amount} ج.م)`;
            actionTaken = 'sync_amount';
          }
        }
      } else if (domain === 'transfer') {
        const existing = await db.getTransferById(botId);
        if (existing) {
          const history = [
            ...(existing.edit_history || []),
            { time: editTimeAr, new: `[تحكيم مدير: الـ ERP صح] ${input.note || ''}`.trim() },
          ];
          if (actionTaken === 'cancel_bot') {
            await db.updateTransfer(botId, {
              status: 'ملغي',
              is_edited: true,
              edited_at: editTimeAr,
              edit_history: history,
            });
            actionSummary = `تم إلغاء التحويل ${botId} في البوت لمطابقة الـ ERP`;
          } else {
            const patch: Record<string, unknown> = {
              is_edited: true,
              edited_at: editTimeAr,
              edit_history: history,
            };
            if (typeof input.erpAmount === 'number' && input.erpAmount > 0) {
              patch.amount = input.erpAmount;
            }
            if (input.erpMethod && input.erpMethod !== '-') {
              patch.method = input.erpMethod;
            }
            await db.updateTransfer(botId, patch);
            actionSummary = `تم تعديل التحويل ${botId} في البوت ليطابق الـ ERP (${input.erpAmount ?? existing.amount} ج.م)`;
            actionTaken = 'sync_amount';
          }
        }
      } else if (domain === 'outflow') {
        const existing = await db.getOutflowById(botId);
        if (existing) {
          const history = [
            ...(existing.edit_history || []),
            { time: editTimeAr, new: `[تحكيم مدير: الـ ERP صح] ${input.note || ''}`.trim() },
          ];
          if (actionTaken === 'cancel_bot') {
            const prevNotes = (existing.notes || '').trim();
            const cancelledNotes = prevNotes.startsWith('[ملغي]') ? prevNotes : `[ملغي] ${prevNotes}`.trim();
            await db.updateOutflow(botId, {
              notes: cancelledNotes,
              is_edited: true,
              edited_at: editTimeAr,
              edit_history: history,
            });
            actionSummary = `تم إلغاء المنصرف ${botId} في البوت لمطابقة الـ ERP`;
          } else {
            const patch: Record<string, unknown> = {
              is_edited: true,
              edited_at: editTimeAr,
              edit_history: history,
            };
            if (typeof input.erpAmount === 'number' && input.erpAmount > 0) {
              patch.amount = input.erpAmount;
            }
            await db.updateOutflow(botId, patch);
            actionSummary = `تم تعديل المنصرف ${botId} في البوت ليطابق الـ ERP (${input.erpAmount ?? existing.amount} ج.م)`;
            actionTaken = 'sync_amount';
          }
        }
      }
    }

    if (!actionSummary) {
      actionSummary = 'تم اعتماد بيانات الـ ERP وإغلاق الاختلاف';
    }
    await db.saveAuditResolution(auditKey, `✅ [الـ ERP هو الصح] ${input.note || actionSummary}`);
  } else if (verdict === 'bot_wins') {
    faultSource = 'erp';
    actionTaken = 'erp_corrected';
    actionSummary = `تم اعتماد بيانات البوت/الإيصال وتوثيق تصحيح الـ ERP${input.responsibleStaff ? ` (الموظف: ${input.responsibleStaff})` : ''}`;
    await db.saveAuditResolution(auditKey, `✅ [البوت/الإيصال هو الصح] ${input.note || actionSummary}`);
    if (input.refreshErpAfter) {
      await syncFromERP().catch(() => {});
    }
  } else {
    faultSource = 'none';
    actionTaken = 'resolve_only';
    actionSummary = `تسوية مبرّرة: ${input.note || 'تمت المراجعة والاعتماد'}`;
    await db.saveAuditResolution(auditKey, `⚖️ [تسوية مبرّرة] ${input.note || 'تمت المراجعة والاعتماد'}`);
  }

  const decision: ArbitrationDecisionRecord = {
    id: `ARB-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    decidedAt: nowIso,
    decidedBy: actor.name || actor.email || 'Admin',
    decidedBySource: actor.source,
    auditKey,
    domain,
    discrepancyType: String(input.discrepancyType || 'unknown'),
    verdict,
    faultSource,
    actionTaken,
    customerName: String(input.customerName || ''),
    botId,
    erpId,
    botAmount: typeof input.botAmount === 'number' ? input.botAmount : null,
    erpAmount: typeof input.erpAmount === 'number' ? input.erpAmount : null,
    responsibleStaff: String(input.responsibleStaff || '').trim(),
    note: String(input.note || actionSummary).trim(),
  };

  await db.appendArbitrationDecision(decision);

  // Active Learning: convert manager answer into REAL executable rule (Alias, Distributor, Free Keyword, Ignored Counterparty, Tolerance)
  let learnedRuleSummary = '';
  if (input.learnRule?.enabled) {
    const taught = await teachBotFromManagerInput(
      {
        type: input.learnRule.type || 'auto',
        note: input.note,
        botCustomerRaw: input.botCustomerRaw,
        erpCustomerName: input.erpCustomerName,
        erpCustomerId: input.erpCustomerId,
        customerName: input.customerName,
        distributorName: input.learnRule.distributorName,
        keyword: input.learnRule.keyword,
        counterpartyName: input.learnRule.counterpartyName,
        toleranceEgp: input.learnRule.toleranceEgp,
        botAmount: input.botAmount,
        erpAmount: input.erpAmount,
      },
      actor
    );
    learnedRuleSummary = taught.summary;
  }

  return {
    success: true,
    decision,
    actionSummary: learnedRuleSummary ? `${actionSummary} • 🧠 ${learnedRuleSummary}` : actionSummary,
    learnedRuleSummary,
  };
}

function extractPairFromArrowText(text: string): { left: string; right: string } | null {
  const firstLine = String(text || '').split(/\r?\n/)[0] || '';
  const m = firstLine.match(/^\s*(.+?)\s*(?:↔|<->|->|==|=)\s*(.+?)\s*$/);
  if (!m) return null;
  const left = m[1].trim();
  const right = m[2].trim();
  if (left.length < 2 || right.length < 2) return null;
  return { left, right };
}

/**
 * Pure, deterministic Arabic intent detector that converts manager explanations
 * into concrete executable learning actions (NOT dead notes!).
 */
export function detectLearningPlan(input: TeachBotInput): DetectedLearningPlan {
  const lType = input.type || 'auto';
  const noteStr = String(input.note || '').trim();
  const kw = String(input.keyword || '').trim();

  const arrowPair =
    extractPairFromArrowText(input.customerName || '') || extractPairFromArrowText(noteStr);
  const botName = (input.botCustomerRaw || arrowPair?.left || '').trim();
  const erpName = (input.erpCustomerName || arrowPair?.right || '').trim();

  // 1. Same Customer Alias ("عميل واحد / شخص واحد / نفس العميل")
  const looksLikeAlias =
    lType === 'alias' ||
    (lType === 'auto' &&
      (/عميل\s*واحد|شخص\s*واحد|نفس\s*العميل|نفس\s*الشخص|اسم\s*واحد|الاثنين\s*واحد|الاتنين\s*واحد|نفس\s*الحساب|ربط\s*الاسم|اسم\s*مستعار/i.test(
        noteStr
      ) ||
        Boolean(arrowPair && /عميل|شخص|نفس|واحد/i.test(noteStr))));

  if (looksLikeAlias && botName && erpName) {
    return {
      kind: 'alias',
      botName,
      erpName,
      summary: `تم ربط الاسمين كعميل واحد دائمًا: "${botName}" ↔ "${erpName}"`,
    };
  }

  // 2. Distributor sub-customer ("تبع الموزع ...")
  const looksLikeDistributor =
    lType === 'distributor' ||
    (lType === 'auto' && /(?:تبع\s*(?:الموزع|موزع)?|عميل\s*موزع|فواتيره\s*باسم\s*الموزع)/i.test(noteStr));

  if (looksLikeDistributor) {
    const distFromNote =
      noteStr.match(/(?:تبع\s*(?:الموزع\s*)?|الموزع\s+|موزع\s+)([^\n\r،,.-]{2,40})/i)?.[1]?.trim() || '';
    const distributorName = (input.distributorName || distFromNote || erpName || '').trim();
    const subCustomer = (botName || input.customerName || '').trim();
    if (distributorName && subCustomer) {
      return {
        kind: 'distributor',
        botName: subCustomer,
        distributorName,
        summary: `تم ربط "${subCustomer}" تحت الموزع "${distributorName}" تلقائيًا`,
      };
    }
  }

  // 3. Free order / sample / catalog keyword
  if (
    lType === 'free_keyword' ||
    (lType === 'auto' &&
      /كتالوج|كارتل|عين[ةه]|عينات|هدي[ةه]|مجان|بروشور|ستاند|دعاي|تالف|تعويض|بدون\s*تحصيل/i.test(noteStr))
  ) {
    const targetKw =
      kw ||
      (noteStr.match(
        /(كتالوجات|كتالوج|كارتلات|كارتلة|كارتله|عينات|عينة|عينه|هدايا|هدية|هديه|بروشور|ستاند|دعاية|بدل\s*تالف|تعويض|بدون\s*تحصيل|مجانا)/i
      )?.[1] ||
        noteStr.split(/\s+/)[0] ||
        '').trim();
    if (targetKw && targetKw.length >= 2) {
      return {
        kind: 'free_keyword',
        keyword: targetKw,
        summary: `تم تعليم البوت استثناء كلمة "${targetKw}" تلقائيًا في الطلبيات المجانية`,
      };
    }
  }

  // 4. Internal / Factory / Rep Counterparty Exclusion
  if (
    lType === 'ignore_counterparty' ||
    (lType === 'auto' &&
      /تحويل\s*داخلي|حرك[ةه]\s*داخلي|داخلي|مصنع|مندوب|حساب\s*الشرك|تجاهل\s*(?:الطرف|العميل|الحساب)/i.test(noteStr))
  ) {
    const cp = (
      input.counterpartyName ||
      erpName ||
      botName ||
      (input.customerName && !input.customerName.includes('↔') ? input.customerName : '')
    ).trim();
    if (cp && cp.length >= 2) {
      return {
        kind: 'ignore_counterparty',
        counterpartyName: cp,
        summary: `تم إضافة "${cp}" لقائمة الحركات الداخلية المستبعدة من فروق العملاء`,
      };
    }
  }

  // 5. Rounding / Small Amount Tolerance
  if (lType === 'tolerance' || (lType === 'auto' && /فرق|فروق|تقريب|قروش|بسيط/i.test(noteStr))) {
    const numFromNote = noteStr.match(/(\d+(?:\.\d+)?)/)?.[1];
    const diffAbs =
      typeof input.botAmount === 'number' && typeof input.erpAmount === 'number'
        ? Math.ceil(Math.abs(input.botAmount - input.erpAmount))
        : 10;
    const targetTol = Math.min(
      500,
      Math.max(1, Number(input.toleranceEgp) || (numFromNote ? Number(numFromNote) : 0) || diffAbs || 10)
    );
    return {
      kind: 'tolerance',
      toleranceEgp: targetTol,
      summary: `تم ضبط سماحية فروق التقريب التلقائية إلى ±${targetTol} ج.م`,
    };
  }

  // 6. Status-only mismatch ignore
  if (lType === 'ignore_status_only' || (lType === 'auto' && /حال[ةه]\s*التسليم|قيد\s*التشغيل/i.test(noteStr))) {
    return {
      kind: 'ignore_status_only',
      summary: 'تم تفعيل التغاضي عن فروق حالة التسليم طالما المبلغ متطابق',
    };
  }

  // 7. Customer exempt
  if (lType === 'customer_exempt' && (input.customerName || botName || erpName)) {
    const target = (botName || erpName || input.customerName || '').trim();
    return {
      kind: 'customer_exempt',
      botName: target,
      summary: `تم حفظ استثناء تلقائي للعميل "${target}"`,
    };
  }

  return {
    kind: 'note',
    summary: noteStr ? `تم حفظ ملاحظة تعلّم: "${noteStr.slice(0, 60)}"` : '',
  };
}

/**
 * Executes a real persistent Active Learning rule without blaming either ERP or Bot.
 */
export async function teachBotFromManagerInput(
  input: TeachBotInput,
  actor?: ArbitrationActor
): Promise<{
  success: boolean;
  appliedKind: DetectedLearningPlan['kind'];
  summary: string;
}> {
  const plan = detectLearningPlan(input);
  const nowIso = new Date().toISOString();
  const rules = await db.getSmartAuditRules();

  if (plan.kind === 'alias' && plan.botName && plan.erpName) {
    const normKey = normalizeArabicName(plan.botName) || cleanCustomerForMatch(plan.botName);
    let resolvedErpId = input.erpCustomerId || null;
    if (!resolvedErpId) {
      const erpCache = await loadErpCache().catch(() => null);
      const erpClean = cleanCustomerForMatch(plan.erpName);
      const found = (erpCache?.customers || []).find(
        (c) =>
          cleanCustomerForMatch(c.name) === erpClean ||
          normalizeArabicName(c.name) === normalizeArabicName(plan.erpName!)
      );
      if (found) resolvedErpId = found.id;
    }
    if (normKey) {
      await db.saveAuditAlias(normKey, {
        erpId: resolvedErpId,
        erpName: plan.erpName,
        rawBotName: plan.botName,
        createdAt: nowIso,
      });
    }
  } else if (plan.kind === 'distributor' && plan.distributorName && plan.botName) {
    const settings = await getSettings();
    const nextGroups = mergeDistributorSubCustomers(
      settings.distributor_groups || [],
      plan.distributorName,
      [plan.botName]
    );
    await saveSettings({ distributor_groups: nextGroups });
  } else if (plan.kind === 'free_keyword' && plan.keyword) {
    const nextKeywords = Array.from(new Set([...(rules.freeOrderKeywords || []), plan.keyword]));
    await db.saveSmartAuditRules({ autoExemptFreeOrders: true, freeOrderKeywords: nextKeywords });
  } else if (plan.kind === 'ignore_counterparty' && plan.counterpartyName) {
    const nextIgnored = Array.from(new Set([...(rules.ignoredCounterparties || []), plan.counterpartyName]));
    await db.saveSmartAuditRules({ ignoredCounterparties: nextIgnored });
  } else if (plan.kind === 'tolerance' && plan.toleranceEgp) {
    const nextTol = Math.min(500, Math.max(rules.amountToleranceEgp, plan.toleranceEgp));
    await db.saveSmartAuditRules({ amountToleranceEgp: nextTol });
  } else if (plan.kind === 'ignore_status_only') {
    await db.saveSmartAuditRules({ ignoreStatusOnlyMismatch: true });
  } else if (plan.kind === 'customer_exempt' && plan.botName) {
    const nextCustom = [
      ...(rules.customRules || []),
      {
        id: `RULE-${Date.now()}`,
        createdAt: nowIso,
        ruleType: 'customer_exempt' as const,
        pattern: plan.botName,
        note: String(input.note || 'استثناء عميل معتمد من المدير').trim(),
      },
    ];
    await db.saveSmartAuditRules({ customRules: nextCustom });
  } else if (plan.kind === 'note' && String(input.note || '').trim()) {
    const noteStr = String(input.note || '').trim();
    const nextCustom = [
      ...(rules.customRules || []),
      {
        id: `RULE-${Date.now()}`,
        createdAt: nowIso,
        ruleType: 'note' as const,
        pattern: (input.customerName || input.keyword || '').trim(),
        note: noteStr,
      },
    ];
    await db.saveSmartAuditRules({ customRules: nextCustom });
  }

  // Optional neutral dismiss of the current auditKey if requested (zero fault on ERP or Bot!)
  if (input.dismissAfter && input.auditKey) {
    await db.saveAuditDismissed(
      input.auditKey,
      plan.summary || String(input.note || ''),
      actor?.name || actor?.email || 'Admin'
    );
  }

  return {
    success: true,
    appliedKind: plan.kind,
    summary: plan.summary || 'تم تحديث ذاكرة البوت الذكية',
  };
}
