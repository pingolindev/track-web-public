/*
 * Copyright (c) 2026 Pingolin LLC
 * This file is part of Pingolin Track.
 *
 * Pingolin Track is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * Pingolin Track is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with Pingolin Track. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * Unified Alerts Store: manages all alert rules and events
 *
 * Combines:
 * - Safety rules (low_battery, offline)
 * - Inactivity alerts (circle-specific inactivity monitoring)
 * - Alert events (triggered notifications)
 *
 * Target user IDs and conditions are encrypted with the circle key.
 */

import { createSignal, createRoot } from 'solid-js';
import { hasCircleKeyInUse, hasCircleKey, encryptData, decryptData, deriveUserPseudonym, SELF_CIRCLE_ID } from '../lib/crypto';
import { apiGet, apiPost, apiPut, apiDelete, isApiSuccess, formatApiError } from '../lib/apiClient';
import { awaitCircleKey, notOpenHere } from '../lib/circleKeyHeal';
import { WAITING_TO_SYNC, circlesStore } from './circles';
import { limitFromResponse, type LimitInfo } from '../lib/limits';
import { lines } from '../lib/pending/lines';
import type { CheckInSchedule } from '../lib/checkInSchedule';
import { refusal } from '../lib/pending/live';
import type { LiveResult, PendingChange, RunContext } from '../lib/pending/model';
import { KEPT, catchUpDelays, circleLabel, keepInstead, registerPendingKind, tooManyText } from './pendingChanges';
import { errorLine } from '../lib/errorLine';

// ============================================================================
// Types
// ============================================================================

export interface EncryptedBlob {
  nonce: string;
  ciphertext: string;
}

export type AlertRuleType = 'low_battery' | 'offline' | 'inactivity';

export interface AlertConditions {
  threshold?: number;  // For low_battery: percentage threshold
  duration?: number;   // For offline: minutes before alert
}

/**
 * Base alert rule interface: common fields for all alert types
 */
interface BaseAlertRule {
  id: string;
  userId: string;
  circleId: string | null;
  ruleType: AlertRuleType;
  isActive: boolean;
  targetUserId: string | null;
  notifyPush: boolean;
  notifyEmail: boolean;
  dayBucket: number;
}

/**
 * Safety rule (low_battery, offline)
 */
export interface SafetyRule extends BaseAlertRule {
  ruleType: 'low_battery' | 'offline';
  conditions: AlertConditions | null;
  notifySms: boolean;
  cooldownMinutes: number | null;
}

/**
 * Inactivity alert rule
 */
export interface InactivityAlertRule extends BaseAlertRule {
  ruleType: 'inactivity';
  circleId: string; // Always required for inactivity
  timeoutHours: number;
  isSelfAlert: boolean;
  /** Also notify when the target starts sharing again (the "back online" recovery). */
  notifyOnReturn: boolean;
  cooldownMinutes: number;
  /**
   * What the rule watches: location updates, or check-ins. A check-in rule
   * goes off when its member hasn't checked in for the timeout.
   */
  watches: InactivityWatches;
  /**
   * Check-in rules: when the rule was made or last turned back on (the server's
   * `armed_at`). With no check-in since, the clock counts from here. Null on a
   * location rule, or one this browser couldn't read.
   */
  armedAt: Date | null;
  /** A check-in rule's kind: within N hours, or by a time of day. Null on a location rule. */
  checkInMode: CheckInMode | null;
  /** A scheduled rule's schedule. */
  schedule: CheckInSchedule | null;
}

export type InactivityWatches = 'location' | 'check_in';
export type CheckInMode = 'once' | 'scheduled';

/** The kinds this app judges and shows: the list routes leave out any other. */
export const CHECK_IN_MODES = 'once,scheduled';

/** A scheduled row's schedule; null on any other row, or one missing a part. */
export function scheduleOf(row: {
  check_in_mode?: string;
  schedule_days?: number;
  schedule_due_minute?: number;
  schedule_from_minute?: number;
  schedule_tz?: string;
  schedule_tz_follows_phone?: boolean;
}): CheckInSchedule | null {
  if (row.check_in_mode !== 'scheduled') return null;
  if (typeof row.schedule_days !== 'number' || typeof row.schedule_due_minute !== 'number' || !row.schedule_tz) return null;
  return {
    days: row.schedule_days,
    dueMinute: row.schedule_due_minute,
    fromMinute: typeof row.schedule_from_minute === 'number' ? row.schedule_from_minute : null,
    tz: row.schedule_tz,
    followsPhone: row.schedule_tz_follows_phone === true,
  };
}

/** A schedule as the routes take it. */
export function scheduleBody(schedule: CheckInSchedule): Record<string, unknown> {
  return {
    schedule_days: schedule.days,
    schedule_due_minute: schedule.dueMinute,
    schedule_from_minute: schedule.fromMinute,
    schedule_tz: schedule.tz,
    schedule_tz_follows_phone: schedule.followsPhone,
  };
}

/** The server's `armed_at` (RFC 3339, with or without fractions); null when absent or unreadable. */
export function parseArmedAt(value: string | undefined): Date | null {
  if (!value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** Whether an alert rule is a check-in rule. */
export function isCheckInRule(rule: AlertRule): boolean {
  return isInactivityAlert(rule) && rule.watches === 'check_in';
}

/**
 * Union type for all alert rules
 */
/**
 * @deprecated Use SafetyRule instead
 */
export type SmartAlertRule = SafetyRule;

export type AlertRule = SafetyRule | InactivityAlertRule;

/**
 * Type guard for inactivity alerts
 */
export function isInactivityAlert(rule: AlertRule): rule is InactivityAlertRule {
  return rule.ruleType === 'inactivity';
}

/**
 * Type guard for safety rules (low_battery, offline)
 */
export function isSafetyRule(rule: AlertRule): rule is SafetyRule {
  return rule.ruleType === 'low_battery' || rule.ruleType === 'offline';
}

/**
 * Alert event (triggered notification)
 */
export interface AlertEvent {
  id: string;
  alertRuleId: string | null;
  userId: string | null;
  targetUserId: string | null;
  alertType: string | null;
  message: string;
  triggeredAt: Date | null;
  acknowledgedDayBucket: number | null;
  dayBucket: number;
}

// ============================================================================
// API Response Types
// ============================================================================

interface SafetyRuleApiResponse {
  id: string;
  user_id: string;
  circle_id: string | null;
  rule_type: string;
  is_active: boolean;
  notify_push: boolean;
  notify_email: boolean;
  notify_sms: boolean;
  cooldown_minutes: number | null;
  encrypted_conditions?: EncryptedBlob;
  /**
   * Legacy plaintext conditions. Rules created before the threshold moved under
   * the circle key carry it here, where the server can read a number it has no
   * use for. New ones send `{}` and seal the value in `encrypted_conditions`.
   * Read as a fallback only, never written with content again.
   */
  conditions?: AlertConditions | null;
  encrypted_target_user_id: EncryptedBlob;
  day_bucket: number;
}

interface InactivityAlertApiResponse {
  id: string;
  user_id: string;
  circle_id: string;
  encrypted_target_user_id: EncryptedBlob;
  timeout_hours: number;
  is_self_alert: boolean;
  notify_push: boolean;
  notify_email: boolean;
  // From routes/inactivity.rs (`InactivityAlertResponse.notify_on_return`): it
  // lets a rule created with "also alert when back online" show that once saved.
  notify_on_return: boolean;
  cooldown_minutes: number;
  is_active: boolean;
  day_bucket: number;
  // Absent from an older server: a location rule.
  watches?: string;
  // Check-in rules only: the countdown on a rule about yourself counts from it.
  armed_at?: string;
  check_in_mode?: string;
  schedule_days?: number;
  schedule_due_minute?: number;
  schedule_from_minute?: number;
  schedule_tz?: string;
  schedule_tz_follows_phone?: boolean;
}

interface AlertEventApiResponse {
  id: string;
  alert_rule_id: string | null;
  encrypted_user_id: EncryptedBlob;
  encrypted_target_user_id: EncryptedBlob;
  alert_type_hash: string;
  encrypted_alert_type: EncryptedBlob;
  message: string;
  metadata: Record<string, unknown> | null;
  day_bucket: number;
  encrypted_triggered_at: EncryptedBlob;
  acknowledged_day_bucket: number | null;
  notified_push: boolean;
  notified_email: boolean;
  notified_sms: boolean;
}

interface SafetyRulesListResponse {
  items: SafetyRuleApiResponse[];
  next_cursor: string | null;
  has_more: boolean;
}

interface AlertEventsListResponse {
  items: AlertEventApiResponse[];
  next_cursor: string | null;
  has_more: boolean;
}

// ============================================================================
// Store Implementation
// ============================================================================

function createAlertsStore() {
  // State
  const [rules, setRules] = createSignal<AlertRule[]>([]);
  const [events, setEvents] = createSignal<AlertEvent[]>([]);
  const [isLoading, setIsLoading] = createSignal(false);
  const [isSaving, setIsSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Structured subscription-gate info (402 with error_code/quota) from the most
  // recent gated action; set alongside `error`, consumed by LimitPrompt.
  const [limitError, setLimitError] = createSignal<LimitInfo | null>(null);

  // ============================================================================
  // Decryption helpers
  // ============================================================================

  const getKeyId = (circleId: string | null): string => {
    return circleId || SELF_CIRCLE_ID;
  };

  const decryptSafetyRule = (response: SafetyRuleApiResponse): SafetyRule => {
    const keyId = getKeyId(response.circle_id);
    const canDecrypt = hasCircleKey(keyId);

    let targetUserId: string | null = null;
    let conditions: AlertConditions | null = null;

    if (canDecrypt) {
      try {
        targetUserId = decryptData(keyId, response.encrypted_target_user_id);
      } catch (err) {
        console.error('[AlertsStore] Failed to decrypt target user ID:', errorLine(err));
      }

      if (response.encrypted_conditions) {
        try {
          const conditionsStr = decryptData(keyId, response.encrypted_conditions);
          conditions = JSON.parse(conditionsStr);
        } catch (err) {
          console.error('[AlertsStore] Failed to decrypt conditions:', errorLine(err));
        }
      }
      // Rules written before the threshold moved under the circle key have no
      // encrypted copy. Without this they read back with no threshold at all,
      // and the edit form would offer the default in place of whatever the
      // user actually chose.
      if (!conditions && response.conditions) {
        conditions = response.conditions;
      }
    }

    return {
      id: response.id,
      userId: response.user_id,
      circleId: response.circle_id,
      ruleType: response.rule_type as 'low_battery' | 'offline',
      isActive: response.is_active,
      targetUserId,
      conditions,
      notifyPush: response.notify_push,
      notifyEmail: response.notify_email,
      notifySms: response.notify_sms,
      cooldownMinutes: response.cooldown_minutes,
      dayBucket: response.day_bucket,
    };
  };

  const decryptInactivityAlert = (response: InactivityAlertApiResponse): InactivityAlertRule => {
    const canDecrypt = hasCircleKey(response.circle_id);
    let targetUserId: string | null = null;

    if (canDecrypt) {
      try {
        targetUserId = decryptData(response.circle_id, response.encrypted_target_user_id);
      } catch (err) {
        console.error('[AlertsStore] Failed to decrypt target user ID:', errorLine(err));
      }
    }

    return {
      id: response.id,
      userId: response.user_id,
      circleId: response.circle_id,
      ruleType: 'inactivity',
      targetUserId,
      timeoutHours: response.timeout_hours,
      isSelfAlert: response.is_self_alert,
      notifyOnReturn: response.notify_on_return ?? false,
      notifyPush: response.notify_push,
      notifyEmail: response.notify_email,
      cooldownMinutes: response.cooldown_minutes,
      isActive: response.is_active,
      dayBucket: response.day_bucket,
      watches: response.watches === 'check_in' ? 'check_in' : 'location',
      armedAt: parseArmedAt(response.armed_at),
      checkInMode: response.watches === 'check_in' ? (response.check_in_mode === 'scheduled' ? 'scheduled' : 'once') : null,
      schedule: scheduleOf(response),
    };
  };

  const decryptEvent = (response: AlertEventApiResponse): AlertEvent => {
    const canDecrypt = hasCircleKeyInUse(SELF_CIRCLE_ID);

    let userId: string | null = null;
    let targetUserId: string | null = null;
    let alertType: string | null = null;
    let triggeredAt: Date | null = null;

    if (canDecrypt) {
      try {
        userId = decryptData(SELF_CIRCLE_ID, response.encrypted_user_id);
      } catch (err) {
        console.error('[AlertsStore] Failed to decrypt user ID:', errorLine(err));
      }

      try {
        targetUserId = decryptData(SELF_CIRCLE_ID, response.encrypted_target_user_id);
      } catch (err) {
        console.error('[AlertsStore] Failed to decrypt target user ID:', errorLine(err));
      }

      try {
        alertType = decryptData(SELF_CIRCLE_ID, response.encrypted_alert_type);
      } catch (err) {
        console.error('[AlertsStore] Failed to decrypt alert type:', errorLine(err));
      }

      try {
        const triggeredAtStr = decryptData(SELF_CIRCLE_ID, response.encrypted_triggered_at);
        // Accept both shapes. Clients seal ISO-8601, but a run of digits is
        // epoch millis: `new Date("1755561234567")` parses that as a date
        // string and yields Invalid Date. Tolerating it here costs one branch
        // and keeps a producer's choice of format from showing up as a broken
        // row.
        triggeredAt = /^\d+$/.test(triggeredAtStr.trim())
          ? new Date(Number(triggeredAtStr.trim()))
          : new Date(triggeredAtStr);
      } catch (err) {
        console.error('[AlertsStore] Failed to decrypt triggered_at:', errorLine(err));
      }
    }

    return {
      id: response.id,
      alertRuleId: response.alert_rule_id,
      userId,
      targetUserId,
      alertType,
      message: response.message,
      triggeredAt,
      acknowledgedDayBucket: response.acknowledged_day_bucket,
      dayBucket: response.day_bucket,
    };
  };

  // ============================================================================
  // Fetch operations
  // ============================================================================

  /**
   * Fetch all alert rules (both safety rules and inactivity alerts)
   */
  /**
   * Every rule as the server lists it now, every page of both lists, or null
   * when any page can't be read: a runner's re-check judges "deleted" or
   * "identical" from the whole lists only.
   */
  const readRulesNow = async (): Promise<AlertRule[] | null> => {
    const smart: SafetyRuleApiResponse[] = [];
    let cursor: string | null = null;
    for (let page = 0; ; page++) {
      if (page >= 50) return null;
      const qs = new URLSearchParams({ limit: '100' });
      if (cursor) qs.set('cursor', cursor);
      const res = await apiGet<SafetyRulesListResponse>(`/api/v1/alert-rules?${qs.toString()}`);
      if (!isApiSuccess(res) || !Array.isArray(res.data?.items)) return null;
      smart.push(...res.data.items);
      if (!res.data.has_more) break;
      if (!res.data.next_cursor) return null;
      cursor = res.data.next_cursor;
    }
    const inactivity: InactivityAlertApiResponse[] = [];
    for (let page = 0; ; page++) {
      if (page >= 50) return null;
      const res = await apiGet<InactivityAlertApiResponse[]>(`/api/v1/inactivity-alerts?limit=100&offset=${page * 100}&include_check_in=true&check_in_modes=${CHECK_IN_MODES}`);
      if (!isApiSuccess(res) || !Array.isArray(res.data)) return null;
      inactivity.push(...res.data);
      if (res.data.length < 100) break;
    }
    const all: AlertRule[] = [...smart.map(decryptSafetyRule), ...inactivity.map(decryptInactivityAlert)];
    setRules(all);
    return all;
  };

  /**
   * The circle-mates' requests that this account's circles watch their
   * check-ins (GET /inactivity-alerts/circle-self-alerts, check-in kind only),
   * for the alert history's check-ins (lib/checkInHistory.ts). Null when the
   * read failed. This browser judges none of them; it only lists whose
   * check-ins belong in the history.
   */
  const readCircleCheckInRequests = async (): Promise<Array<{ circleId: string; userId: string }> | null> => {
    try {
      const res = await apiGet<Array<{ user_id: string; circle_id: string; watches?: string }>>(
        `/api/v1/inactivity-alerts/circle-self-alerts?include_check_in=true&check_in_modes=${CHECK_IN_MODES}`,
      );
      if (!isApiSuccess(res) || !Array.isArray(res.data)) return null;
      return res.data
        .filter((r) => r.watches === 'check_in')
        .map((r) => ({ circleId: r.circle_id, userId: r.user_id }));
    } catch {
      return null;
    }
  };

  const fetchRules = async (opts?: { quiet?: boolean }): Promise<AlertRule[]> => {
    setIsLoading(true);
    // `quiet`: a run of the runner's reads them, and leaves this store's error as it is.
    if (!opts?.quiet) setError(null);

    try {
      // Fetch both types in parallel
      const [smartResponse, inactivityResponse] = await Promise.all([
        apiGet<SafetyRulesListResponse>('/api/v1/alert-rules'),
        // `include_check_in`: without it the server leaves check-in rules
        // out, for the apps that would judge them by location.
        apiGet<InactivityAlertApiResponse[]>(`/api/v1/inactivity-alerts?include_check_in=true&check_in_modes=${CHECK_IN_MODES}`),
      ]);

      const allRules: AlertRule[] = [];

      if (isApiSuccess(smartResponse)) {
        const smartRules = smartResponse.data.items.map(decryptSafetyRule);
        allRules.push(...smartRules);
      } else {
        console.error('[AlertsStore] fetchRules safety rules error:', smartResponse.error);
      }

      if (isApiSuccess(inactivityResponse)) {
        const inactivityRules = inactivityResponse.data.map(decryptInactivityAlert);
        allRules.push(...inactivityRules);
      } else {
        console.error('[AlertsStore] fetchRules inactivity alerts error:', inactivityResponse.error);
      }

      setRules(allRules);
      return allRules;
    } catch (err) {
      const message = formatApiError(err);
      if (!opts?.quiet) setError(message);
      console.error('[AlertsStore] fetchRules error:', errorLine(err));
      return [];
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Fetch alert events
   */
  const fetchEvents = async (): Promise<AlertEvent[]> => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await apiGet<AlertEventsListResponse>('/api/v1/alert-events');

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      const decryptedEvents = response.data.items.map(decryptEvent);
      setEvents(decryptedEvents);
      return decryptedEvents;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[AlertsStore] fetchEvents error:', errorLine(err));
      return [];
    } finally {
      setIsLoading(false);
    }
  };

  // ============================================================================
  // Create operations
  // ============================================================================

  /**
   * Create a safety rule (low_battery, offline)
   */
  const createSafetyRule = async (params: {
    circleId: string | null;
    targetUserId: string;
    ruleType: 'low_battery' | 'offline';
    conditions: AlertConditions;
    notifyPush?: boolean;
    notifyEmail?: boolean;
    notifySms?: boolean;
    cooldownMinutes?: number;
    /** Their name as the screen shows it, for the lines of a rule kept while behind. */
    targetName?: string;
  }, run?: RunContext): Promise<string | typeof KEPT | null> => {
    const keyId = getKeyId(params.circleId);

    if (!(await awaitCircleKey(keyId, run ? [] : params.circleId ? catchUpDelays() : undefined))) {
      if (run) {
        run.result = { status: 'behind' };
        return null;
      }
      if (params.circleId) {
        // Behind this circle only: kept, and set up once this browser catches up.
        const kept = await keepInstead({
          circleId: params.circleId,
          kind: 'batteryAlert',
          inputs: {
            targetUserId: params.targetUserId,
            ruleType: params.ruleType,
            conditions: { ...params.conditions },
            notifyPush: params.notifyPush ?? true,
            notifyEmail: params.notifyEmail ?? false,
            notifySms: params.notifySms ?? false,
            cooldownMinutes: params.cooldownMinutes ?? null,
            labels: { name: params.targetName, circle: circleLabel(params.circleId) },
          },
        });
        if (kept && 'kept' in kept) return KEPT;
        if (kept) {
          setError(tooManyText(params.circleId));
          return null;
        }
      }
      setError(notOpenHere(keyId));
      return null;
    }

    setIsSaving(true);
    // A run's (the runner's) never touches this store's error or limit: no one
    // tapped anything, and a dialog open meanwhile shows them.
    if (!run) {
      setError(null);
      setLimitError(null);
    }

    try {
      const dayBucket = Math.floor(Date.now() / (24 * 60 * 60 * 1000));

      const encryptedTargetUserId = encryptData(keyId, params.targetUserId);
      const encryptedConditions = encryptData(keyId, JSON.stringify(params.conditions));

      const request = {
        circle_id: params.circleId,
        // A resend of the same kept change is answered with the first row.
        client_request_id: run?.requestId,
        target_user_id: params.targetUserId,
        rule_type: params.ruleType,
        // Always empty. `conditions` is a NOT NULL plaintext column, and the
        // server evaluates nothing, so it has no use for the threshold. The
        // real value goes in `encrypted_conditions` below, sealed with the
        // circle key, which is where the device that does the comparing reads
        // it.
        conditions: {},
        notify_push: params.notifyPush ?? true,
        notify_email: params.notifyEmail ?? false,
        notify_sms: params.notifySms ?? false,
        cooldown_minutes: params.cooldownMinutes,
        encrypted_conditions: encryptedConditions,
        encrypted_target_user_id: encryptedTargetUserId,
        day_bucket: dayBucket,
      };

      await run?.beforeRequest?.();
      const response = await apiPost<string>('/api/v1/alert-rules', request);

      if (!isApiSuccess(response)) {
        if (run) run.result = createRefusal(response);
        if (!run) setLimitError(limitFromResponse(response));
        throw new Error(response.error);
      }
      if (run) run.result = { status: 'done' };

      await fetchRules({ quiet: !!run });
      return response.data;
    } catch (err) {
      if (run) run.result ??= { status: 'transient', sent: false };
      const message = formatApiError(err);
      if (!run) setError(message);
      console.error('[AlertsStore] createSafetyRule error:', errorLine(err));
      return null;
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Create an inactivity alert rule
   */
  const createInactivityAlert = async (params: {
    circleId: string;
    targetUserId: string;
    timeoutMinutes: number;
    isSelfAlert: boolean;
    notifyPush: boolean;
    notifyOnReturn?: boolean;
    /** Location updates (the default) or check-ins. */
    watches?: InactivityWatches;
    /** A check-in rule's kind; once when absent. */
    checkInMode?: CheckInMode;
    /** A scheduled rule's schedule. */
    schedule?: CheckInSchedule | null;
    /** Their name as the screen shows it, for the lines of an alert kept while behind. */
    targetName?: string;
  }, run?: RunContext): Promise<string | typeof KEPT | null> => {
    setIsSaving(true);
    // A run's (the runner's) never touches this store's error or limit: no one
    // tapped anything, and a dialog open meanwhile shows them.
    if (!run) {
      setError(null);
      setLimitError(null);
    }

    try {
      // Behind this circle: kept, and set up once this browser catches up; when
      // it can't be kept, refused with the "waiting to sync" line, never with
      // what encryptData throws without the key.
      if (!(await awaitCircleKey(params.circleId, run ? [] : catchUpDelays()))) {
        if (run) {
          run.result = { status: 'behind' };
          return null;
        }
        const kept = await keepInstead({
          circleId: params.circleId,
          kind: 'inactivityAlert',
          inputs: {
            targetUserId: params.targetUserId,
            timeoutMinutes: params.timeoutMinutes,
            isSelfAlert: params.isSelfAlert,
            notifyPush: params.notifyPush,
            notifyOnReturn: params.notifyOnReturn ?? false,
            watches: params.watches ?? 'location',
            checkInMode: params.checkInMode,
            schedule: params.schedule ?? null,
            labels: { name: params.targetName, circle: circleLabel(params.circleId) },
          },
        });
        if (kept && 'kept' in kept) return KEPT;
        setError(kept ? tooManyText(params.circleId) : WAITING_TO_SYNC);
        return null;
      }
      let encryptedTargetUserId: ReturnType<typeof encryptData> | null = null;
      try {
        encryptedTargetUserId = encryptData(params.circleId, params.targetUserId);
      } catch {
        encryptedTargetUserId = null;
      }
      if (!encryptedTargetUserId) {
        throw new Error(WAITING_TO_SYNC);
      }

      const dayBucket = Math.floor(Date.now() / (1000 * 60 * 60 * 24));

      await run?.beforeRequest?.();
      const response = await apiPost<string>('/api/v1/inactivity-alerts', {
        circle_id: params.circleId,
        // A resend of the same kept change is answered with the first row.
        client_request_id: run?.requestId,
        target_user_id: params.targetUserId,
        // Server-eval pseudonym so the worker can resolve last-seen: the server
        // can't derive it, having no circle key in the clear. An inactivity
        // alert stored without it never fires.
        target_user_pseudonym: deriveUserPseudonym(params.circleId, params.targetUserId) ?? undefined,
        encrypted_target_user_id: encryptedTargetUserId,
        timeout_minutes: params.timeoutMinutes,
        is_self_alert: params.isSelfAlert,
        notify_push: params.notifyPush,
        // Back online is a location notice; a check-in rule never has it.
        notify_on_return: params.watches === 'check_in' ? false : (params.notifyOnReturn ?? false),
        day_bucket: dayBucket,
        watches: params.watches ?? 'location',
        ...(params.watches === 'check_in' ? { check_in_mode: params.checkInMode ?? 'once' } : {}),
        ...(params.watches === 'check_in' && params.checkInMode === 'scheduled' && params.schedule
          ? scheduleBody(params.schedule) : {}),
      });

      if (!isApiSuccess(response)) {
        if (run) run.result = createRefusal(response);
        if (!run) setLimitError(limitFromResponse(response));
        throw new Error(response.error);
      }
      if (run) run.result = { status: 'done' };

      await fetchRules({ quiet: !!run });
      return response.data;
    } catch (err) {
      if (run) run.result ??= { status: 'transient', sent: false };
      const message = formatApiError(err);
      if (!run) setError(message);
      console.error('[AlertsStore] createInactivityAlert error:', errorLine(err));
      return null;
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Unified create function: routes to appropriate API based on rule type
   */
  const createRule = async (params: {
    circleId: string | null;
    targetUserId: string;
    ruleType: AlertRuleType;
    // Safety rule params
    conditions?: AlertConditions;
    notifyPush?: boolean;
    notifyEmail?: boolean;
    notifySms?: boolean;
    cooldownMinutes?: number;
    // Inactivity alert params
    timeoutMinutes?: number;
    isSelfAlert?: boolean;
  }): Promise<string | typeof KEPT | null> => {
    if (params.ruleType === 'inactivity') {
      if (!params.circleId) {
        setError('Circle ID is required for inactivity alerts');
        return null;
      }
      return createInactivityAlert({
        circleId: params.circleId,
        targetUserId: params.targetUserId,
        timeoutMinutes: params.timeoutMinutes ?? 30,
        isSelfAlert: params.isSelfAlert ?? false,
        notifyPush: params.notifyPush ?? true,
      });
    } else {
      return createSafetyRule({
        circleId: params.circleId,
        targetUserId: params.targetUserId,
        ruleType: params.ruleType,
        conditions: params.conditions ?? {},
        notifyPush: params.notifyPush,
        notifyEmail: params.notifyEmail,
        notifySms: params.notifySms,
        cooldownMinutes: params.cooldownMinutes,
      });
    }
  };

  // ============================================================================
  // Update operations
  // ============================================================================

  /**
   * Update a safety rule
   */
  const updateSafetyRule = async (ruleId: string, params: {
    circleId: string | null;
    targetUserId: string;
    ruleType: 'low_battery' | 'offline';
    conditions: AlertConditions;
    notifyPush: boolean;
    notifyEmail: boolean;
    notifySms: boolean;
    cooldownMinutes?: number;
  }, run?: RunContext): Promise<boolean | typeof KEPT> => {
    const keyId = getKeyId(params.circleId);

    if (!(await awaitCircleKey(keyId, run ? [] : params.circleId ? catchUpDelays() : undefined))) {
      if (run) {
        run.result = { status: 'behind' };
        return false;
      }
      const shown = rules().find((r) => r.id === ruleId);
      if (params.circleId && shown && isSafetyRule(shown) && shown.targetUserId !== null) {
        // Behind this circle only: what the person changed is kept, with the
        // rule as they saw it (`seen`), and laid over the rule once this
        // browser catches up, if it is still as they saw it. A rule this
        // browser couldn't read isn't kept: there is nothing to bind the
        // change to.
        const kept = await keepInstead({
          circleId: params.circleId,
          kind: 'alertChange',
          inputs: { ruleId, fields: changedRuleFields(shown, params), labels: { circle: circleLabel(params.circleId) } },
          seen: ruleFieldsOf(shown),
        });
        if (kept && 'kept' in kept) return KEPT;
        if (kept) {
          setError(tooManyText(params.circleId));
          return false;
        }
      }
      setError(notOpenHere(keyId));
      return false;
    }

    setIsSaving(true);
    // A run's (the runner's) never touches this store's error or limit: no one
    // tapped anything, and a dialog open meanwhile shows them.
    if (!run) {
      setError(null);
      setLimitError(null);
    }

    try {
      const dayBucket = Math.floor(Date.now() / (24 * 60 * 60 * 1000));

      const encryptedTargetUserId = encryptData(keyId, params.targetUserId);
      const encryptedConditions = encryptData(keyId, JSON.stringify(params.conditions));

      const request = {
        circle_id: params.circleId,
        target_user_id: params.targetUserId,
        rule_type: params.ruleType,
        // Empty for the same reason as on create.
        conditions: {},
        notify_push: params.notifyPush,
        notify_email: params.notifyEmail,
        notify_sms: params.notifySms,
        cooldown_minutes: params.cooldownMinutes,
        encrypted_conditions: encryptedConditions,
        encrypted_target_user_id: encryptedTargetUserId,
        day_bucket: dayBucket,
      };

      await run?.beforeRequest?.();
      const response = await apiPut<void>(`/api/v1/alert-rules/${ruleId}`, request);

      if (!isApiSuccess(response)) {
        if (run) run.result = refusal(response);
        if (!run) setLimitError(limitFromResponse(response));
        throw new Error(response.error);
      }
      if (run) run.result = { status: 'done' };

      await fetchRules({ quiet: !!run });
      return true;
    } catch (err) {
      if (run) run.result ??= { status: 'transient', sent: false };
      const message = formatApiError(err);
      if (!run) setError(message);
      console.error('[AlertsStore] updateSafetyRule error:', errorLine(err));
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Update a rule: only safety rules support updates currently
   */
  const updateRule = async (ruleId: string, params: {
    circleId: string | null;
    targetUserId: string;
    ruleType: AlertRuleType;
    conditions: AlertConditions;
    notifyPush: boolean;
    notifyEmail: boolean;
    notifySms: boolean;
    cooldownMinutes?: number;
  }, run?: RunContext): Promise<boolean | typeof KEPT> => {
    if (params.ruleType === 'inactivity') {
      // Inactivity alerts don't support update: delete and recreate
      if (!run) setError('Inactivity alerts cannot be updated. Delete and create a new one.');
      if (run) run.result = { status: 'permanent' };
      return false;
    }

    return updateSafetyRule(ruleId, {
      ...params,
      ruleType: params.ruleType as 'low_battery' | 'offline',
    }, run);
  };

  // ============================================================================
  // Delete operations
  // ============================================================================

  /**
   * Delete a rule: routes to appropriate API based on rule type
   */
  const deleteRule = async (ruleId: string): Promise<boolean> => {
    setError(null);

    // Find the rule to determine its type
    const rule = rules().find(r => r.id === ruleId);

    try {
      let response;
      if (rule && isInactivityAlert(rule)) {
        response = await apiDelete<void>(`/api/v1/inactivity-alerts/${ruleId}`);
      } else {
        response = await apiDelete<void>(`/api/v1/alert-rules/${ruleId}`);
      }

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      // Remove from local state
      setRules(prev => prev.filter(r => r.id !== ruleId));
      return true;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[AlertsStore] deleteRule error:', errorLine(err));
      return false;
    }
  };

  // ============================================================================
  // Event operations
  // ============================================================================

  /**
   * Acknowledge an alert event
   */
  const acknowledgeEvent = async (eventId: string): Promise<boolean> => {
    setError(null);

    try {
      const response = await apiPost<void>(`/api/v1/alert-events/${eventId}/acknowledge`, {});

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      // Update local state
      setEvents(prev => prev.map(e =>
        e.id === eventId
          ? { ...e, acknowledgedDayBucket: Math.floor(Date.now() / (24 * 60 * 60 * 1000)) }
          : e
      ));

      return true;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[AlertsStore] acknowledgeEvent error:', errorLine(err));
      return false;
    }
  };

  // ============================================================================
  // Computed helpers
  // ============================================================================

  /**
   * Get unacknowledged events count
   */
  const getUnacknowledgedCount = (): number => {
    return events().filter(e => e.acknowledgedDayBucket === null).length;
  };

  /**
   * Get safety rules only
   */
  const safetyRules = (): SafetyRule[] => {
    return rules().filter(isSafetyRule);
  };

  /**
   * Get inactivity alerts only
   */
  const inactivityAlerts = (): InactivityAlertRule[] => {
    return rules().filter(isInactivityAlert);
  };

  /**
   * Clear all state
   */
  const clearState = () => {
    setRules([]);
    setEvents([]);
    setError(null);
  };

  return {
    // State (read-only)
    rules,
    events,
    isLoading,
    isSaving,
    error,
    limitError,

    // Computed
    safetyRules,
    inactivityAlerts,

    // Actions
    fetchRules,
    readRulesNow,
    readCircleCheckInRequests,
    fetchEvents,
    createRule,
    createSafetyRule,
    createInactivityAlert,
    updateRule,
    deleteRule,
    acknowledgeEvent,
    getUnacknowledgedCount,
    clearState,
  };
}

// Export singleton store
export const alertsStore = createRoot(createAlertsStore);

// ---------------------------------------------------------------------------
// A rule kept while this browser was behind its circle,
// carried out later by the same createSafetyRule / updateRule /
// createInactivityAlert the alerts dialog calls.
// ---------------------------------------------------------------------------

type RuleFields = {
  targetUserId: string;
  ruleType: 'low_battery' | 'offline';
  conditions: AlertConditions;
  notifyPush: boolean;
  notifyEmail: boolean;
  notifySms: boolean;
  cooldownMinutes?: number;
};

/** A rule's fields as a change of it compares them (its `seen`, and the rule now). */
function ruleFieldsOf(r: SafetyRule): Record<string, unknown> {
  return {
    targetUserId: r.targetUserId,
    ruleType: r.ruleType,
    conditions: { ...(r.conditions ?? {}) },
    notifyPush: r.notifyPush,
    notifyEmail: r.notifyEmail,
    notifySms: r.notifySms,
    cooldownMinutes: r.cooldownMinutes ?? null,
  };
}

const RULE_FIELDS = ['targetUserId', 'ruleType', 'conditions', 'notifyPush', 'notifyEmail', 'notifySms', 'cooldownMinutes'] as const;

/** The same fields, field by field (conditions by value). */
function sameRuleFields(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return RULE_FIELDS.every((k) => JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null));
}

/** A kept change holds only what the person changed from the rule as shown, to lay over the rule as it is later. */
function changedRuleFields(shown: AlertRule | undefined, next: RuleFields): Partial<RuleFields> {
  const was = shown && isSafetyRule(shown) ? shown : undefined;
  const out: Partial<RuleFields> = {};
  if (!was || was.targetUserId !== next.targetUserId) out.targetUserId = next.targetUserId;
  if (!was || was.ruleType !== next.ruleType) out.ruleType = next.ruleType;
  if (!was || JSON.stringify(was.conditions ?? {}) !== JSON.stringify(next.conditions ?? {})) out.conditions = { ...next.conditions };
  if (!was || was.notifyPush !== next.notifyPush) out.notifyPush = next.notifyPush;
  if (!was || was.notifyEmail !== next.notifyEmail) out.notifyEmail = next.notifyEmail;
  if (!was || was.notifySms !== next.notifySms) out.notifySms = next.notifySms;
  if (next.cooldownMinutes !== undefined && (!was || was.cooldownMinutes !== next.cooldownMinutes)) out.cooldownMinutes = next.cooldownMinutes;
  return out;
}

/** A create refused: a resend of a change whose row is gone is done. */
function createRefusal(res: Parameters<typeof refusal>[0]): LiveResult {
  return res.errorCode === 'request_already_done' ? { status: 'already' } : refusal(res);
}

/** The line for a refusal: the limit reached, else not done. A 403 or 404 couldn't run; the next re-check decides. */
function ruleRefusalLine(c: PendingChange, r: Extract<LiveResult, { status: 'permanent' }>) {
  if (r.quota) return lines.limitReached(c, r.quota);
  return lines.notDone(c);
}

/** Whether the member is still in the circle. Null when it can't be read. */
async function memberStillIn(circleId: string, userId: string): Promise<boolean | null> {
  const members = await circlesStore.memberIdsNow(circleId);
  return members ? members.has(userId.toLowerCase()) : null;
}

// A low-battery (or offline) alert, kept a week. No identical rule already
// (made on another device meanwhile, or this change's own lost answer: done).
registerPendingKind('batteryAlert', {
  seesOwnLanding: true,
  recheck: async (c) => {
    const i = c.inputs as unknown as RuleFields;
    const still = await memberStillIn(c.circleId, String(i.targetUserId));
    if (still === null) throw new Error('the members could not be read');
    if (!still) return { status: 'drop', line: lines.memberLeft(c) };
    const rules = await alertsStore.readRulesNow();
    if (!rules) throw new Error('the alerts could not be read');
    const identical = rules.some((r) =>
      isSafetyRule(r)
      && r.isActive
      && r.circleId === c.circleId
      && r.targetUserId?.toLowerCase() === String(i.targetUserId).toLowerCase()
      && r.ruleType === i.ruleType
      && JSON.stringify(r.conditions ?? {}) === JSON.stringify(i.conditions ?? {}));
    return identical ? { status: 'alreadyDone' } : { status: 'run' };
  },
  run: async (c, ctx) => {
    const i = c.inputs as unknown as RuleFields & { cooldownMinutes?: number | null };
    await alertsStore.createSafetyRule({
      circleId: c.circleId,
      targetUserId: String(i.targetUserId),
      ruleType: i.ruleType,
      conditions: { ...(i.conditions ?? {}) },
      notifyPush: i.notifyPush,
      notifyEmail: i.notifyEmail,
      notifySms: i.notifySms,
      cooldownMinutes: i.cooldownMinutes ?? undefined,
    }, ctx);
    if (ctx.result?.status === 'already') ctx.result = { status: 'done' };
  },
  refusalLine: ruleRefusalLine,
});

// A rule's change, kept a week. The rule still exists, in the whole list; still
// as the person saw it (`seen`) → run; already what the change would make it →
// done, no request; changed on another device meanwhile → a line says so, never
// overwritten.
registerPendingKind('alertChange', {
  seesOwnLanding: true,
  recheck: async (c) => {
    const rules = await alertsStore.readRulesNow();
    if (!rules) throw new Error('the alerts could not be read');
    const rule = rules.find((r) => r.id === c.inputs.ruleId);
    if (!rule || !isSafetyRule(rule)) return { status: 'drop', line: lines.alertDeleted(c) };
    if (rule.targetUserId === null) throw new Error('the alert could not be read');
    const now = ruleFieldsOf(rule);
    const seen = c.seen as Record<string, unknown>;
    if (sameRuleFields(now, seen)) return { status: 'run' };
    if (sameRuleFields(now, { ...seen, ...((c.inputs.fields ?? {}) as Record<string, unknown>) })) return { status: 'alreadyDone' };
    return { status: 'drop', line: lines.alertChangedMeanwhile(c) };
  },
  run: async (c, ctx) => {
    const rule = alertsStore.rules().find((r) => r.id === c.inputs.ruleId);
    const f = (c.inputs.fields ?? {}) as Partial<RuleFields>;
    const target = f.targetUserId ?? (rule && isSafetyRule(rule) ? rule.targetUserId : null);
    if (!rule || !isSafetyRule(rule) || !target) {
      // Not in the list this browser holds now: the next re-check decides.
      ctx.result = { status: 'couldNotRun' };
      return;
    }
    await alertsStore.updateRule(rule.id, {
      circleId: rule.circleId,
      targetUserId: target,
      ruleType: f.ruleType ?? rule.ruleType,
      conditions: { ...(f.conditions ?? rule.conditions ?? {}) },
      notifyPush: f.notifyPush ?? rule.notifyPush,
      notifyEmail: f.notifyEmail ?? rule.notifyEmail,
      notifySms: f.notifySms ?? rule.notifySms,
      cooldownMinutes: f.cooldownMinutes ?? rule.cooldownMinutes ?? undefined,
    }, ctx);
  },
  refusalLine: ruleRefusalLine,
});

// An inactivity alert, kept a week. The member (or, for one about yourself,
// you) still in the circle; no identical alert already.
registerPendingKind('inactivityAlert', {
  seesOwnLanding: true,
  recheck: async (c) => {
    const i = c.inputs as { targetUserId?: unknown; timeoutMinutes?: unknown; isSelfAlert?: unknown; watches?: unknown; checkInMode?: unknown };
    const target = String(i.targetUserId ?? '').toLowerCase();
    const still = await memberStillIn(c.circleId, target);
    if (still === null) throw new Error('the members could not be read');
    if (!still) return { status: 'drop', line: lines.memberLeft(c) };
    const rules = await alertsStore.readRulesNow();
    if (!rules) throw new Error('the alerts could not be read');
    const identical = rules.some((r) =>
      isInactivityAlert(r)
      && r.isActive
      && r.circleId === c.circleId
      && r.targetUserId?.toLowerCase() === target
      && r.isSelfAlert === (i.isSelfAlert === true)
      && r.watches === (i.watches === 'check_in' ? 'check_in' : 'location')
      && (r.watches !== 'check_in' || r.checkInMode === (i.checkInMode === 'scheduled' ? 'scheduled' : 'once'))
      && (r.checkInMode === 'scheduled' || Math.round(r.timeoutHours * 60) === Number(i.timeoutMinutes)));
    return identical ? { status: 'alreadyDone' } : { status: 'run' };
  },
  run: async (c, ctx) => {
    const i = c.inputs as { targetUserId?: unknown; timeoutMinutes?: unknown; isSelfAlert?: unknown; notifyPush?: unknown; notifyOnReturn?: unknown; watches?: unknown; checkInMode?: unknown; schedule?: unknown };
    await alertsStore.createInactivityAlert({
      circleId: c.circleId,
      targetUserId: String(i.targetUserId),
      timeoutMinutes: Number(i.timeoutMinutes),
      isSelfAlert: i.isSelfAlert === true,
      notifyPush: i.notifyPush !== false,
      notifyOnReturn: i.notifyOnReturn === true,
      // A change kept before check-in rules existed has none: a location rule.
      watches: i.watches === 'check_in' ? 'check_in' : 'location',
      checkInMode: i.checkInMode === 'scheduled' ? 'scheduled' : 'once',
      schedule: (i.schedule as CheckInSchedule | null | undefined) ?? null,
    }, ctx);
    if (ctx.result?.status === 'already') ctx.result = { status: 'done' };
  },
  refusalLine: ruleRefusalLine,
});

// ============================================================================
// Backward compatibility exports
// ============================================================================

// Re-export types with old names for backward compatibility
export type { AlertConditions as AlertRuleConditions };
export type InactivityAlert = InactivityAlertRule;
/** @deprecated Use isSafetyRule instead */
export const isSmartAlert = isSafetyRule;

// Create compatibility wrappers that delegate to the unified store
export const alertRulesStore = {
  rules: () => alertsStore.safetyRules(),
  events: alertsStore.events,
  isLoading: alertsStore.isLoading,
  isSaving: alertsStore.isSaving,
  error: alertsStore.error,
  limitError: alertsStore.limitError,
  fetchRules: alertsStore.fetchRules,
  createRule: alertsStore.createSafetyRule,
  updateRule: alertsStore.updateRule,
  deleteRule: alertsStore.deleteRule,
  fetchEvents: alertsStore.fetchEvents,
  acknowledgeEvent: alertsStore.acknowledgeEvent,
  getUnacknowledgedCount: alertsStore.getUnacknowledgedCount,
  clearState: alertsStore.clearState,
};

export const inactivityAlertsStore = {
  alerts: alertsStore.inactivityAlerts,
  isLoading: alertsStore.isLoading,
  isSaving: alertsStore.isSaving,
  error: alertsStore.error,
  limitError: alertsStore.limitError,
  fetchAlerts: alertsStore.fetchRules,
  createAlert: alertsStore.createInactivityAlert,
  deleteAlert: alertsStore.deleteRule,
  clearState: alertsStore.clearState,
};
