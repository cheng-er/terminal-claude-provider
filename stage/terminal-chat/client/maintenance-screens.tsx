import {useCallback, useEffect, useRef, useState, type ReactNode} from "react";
import {Pressable, Text, View} from "react-native";
import {useRpc} from "@getpaseo/plugin/client";
import type {z} from "zod";
import {cleanupApplyRpc, cleanupPreviewRpc, cleanupBlockedItemSchema, cleanupPreviewDataSchema} from "../shared/cleanup-contract";
import {versionsRpc, type VersionHistoryEntry, type VersionsData} from "../shared/versions-contract";
import {
  resolveUiI18n, useBackupPreview, useCompatibility, useRollbackPreview, useUiI18n, withUiI18n,
  type CleanupBackupPreview, type ExperienceResult, type RollbackPreview, type UiLocale,
} from "./experience-client";
import type {Tokens} from "./theme-tokens";
import {
  Button, Card, CardEmpty, Checkbox, CompatibilityPanel, ConfirmDialog, CopyResult, DiagnosticCopy, Disclosure, ErrorState, ExperienceError,
  Frame, Glyph, LoadingFrame, LoadingState, NativeCard, Notice, PageLink, Pill, Row, SCREEN_IDS, Section, TechnicalDetails, clock, monthDay, relativeTime,
  useCopyWithFallback, useDiagnosticCopy, useLatestLoad, useRequested, useTokens, type ScreenProps,
} from "./ui-kit";

export type CleanupData = z.infer<typeof cleanupPreviewDataSchema>;
export type CleanupBlocked = z.infer<typeof cleanupBlockedItemSchema>;
type Group = CleanupData["groups"][number];
type ApplyReply = z.infer<typeof cleanupApplyRpc.output>;
type Outcome = {tone: "success" | "warning" | "danger"; text: string; skipped: CleanupBlocked[]; code?: string; backupId?: string; retry?: string};

export const CLEANUP_TITLES: Record<Group["kind"], string> = {
  "run-not-ended": "已结束的旧会话记录",
  "orphan-delivery-ledger": "旧消息记录",
  "stale-intent-conflict": "旧启动记录",
  "mcp-notice-residue": "旧会话提示",
  "clear-receipt-residue": "旧清空记录",
  "bindings-rebuild-residue": "旧会话检查记录",
  "attachment-retention-unverified": "旧图片清理记录",
};

const STATIC_BLOCKED_TEXT: Partial<Record<CleanupBlocked["reason"], string>> = {
  PROCESS_ALIVE_OR_UNCONFIRMED: "还不能确认旧终端已退出。请在工作区核对，再重新检查。",
  DELIVERY_UNCONFIRMED: "有消息还没确认送到，请回原会话核对，再重新检查。",
  SERVICE_RUNNING_GLOBAL_LEDGER: "后台服务还在用这项记录。等后台停止后再检查。",
  LEGACY_TAKEOVER_PENDING: "旧终端还在切换，请等切换完成后重新检查。",
};

export function blockedText(item: CleanupBlocked, locale?: UiLocale): string {
  const {t} = resolveUiI18n(locale);
  const explanation = STATIC_BLOCKED_TEXT[item.reason];
  if (explanation) return t(explanation);
  const name = item.sessionTitle === null
    ? t("有一个会话")
    : t("「{name}」", {name: item.sessionTitle});
  if (item.reason === "SESSION_RUNNING") {
    return t("{name}正在使用这项记录，暂时不能清理。请在 Paseo 结束对应会话后重新检查。", {name});
  }
  if (item.reason === "SESSION_START_FAILED") return t("{name}上次没能启动，请先收起失败会话，再重新检查。", {name});
  return t("有 {count} 项旧记录需要人工核对，请复制诊断摘要。", {count: item.count});
}

const CHANGED_MSG = {tone: "warning" as const, text: "记录已有变化，请重新检查并确认这次要清理的内容。", retry: "重新检查"};
const UNCONFIRMED = {tone: "warning" as const, text: "清理结果尚未确认。请先核对清理记录和最新检查结果，再决定是否重试。", retry: "重新检查"};
const APPLY_CODE_MESSAGES: Partial<Record<string, Omit<Outcome, "skipped">>> = {
  SELECTION_INVALID: {tone: "warning", text: "有几项记录需要一起清理。请重新检查，再确认选中的记录。", retry: "重新检查"},
  STALE_PREVIEW: CHANGED_MSG, STATE_DRIFT: CHANGED_MSG, SERVICE_STATE_CHANGED: CHANGED_MSG,
  RUN_PROCESS_ALIVE: {tone: "warning", text: "有会话还没完全退出。请确认它已结束，再重新检查。", retry: "重新检查"},
  BACKUP_FAILED: {tone: "danger", text: "这次未清理。请先检查备份位置是否可用。", retry: "重新检查"},
  LOCK_BUSY: {tone: "warning", text: "另一项操作正在使用这些记录，请稍后重新检查。", retry: "稍后重新检查"},
};

export function applyMessage(v: ApplyReply | null, locale?: UiLocale): Outcome {
  const {t, locale: language} = resolveUiI18n(locale);
  const join = (first: string, second: string) => language === "en" ? first + " " + second : first + second;
  const failure = (message: Omit<Outcome, "skipped">): Outcome => ({
    ...message, text: t(message.text), retry: message.retry ? t(message.retry) : undefined, skipped: [],
  });
  if (v == null) return failure(UNCONFIRMED);
  if ("ok" in v && v.ok) {
    if (!Array.isArray(v.skipped)) return failure(UNCONFIRMED);
    const count = v.skipped.reduce((s, i) => s + i.count, 0);
    const done = t("已清理 {count} 项。", {count: v.cleanedCount});
    return {tone: "success", text: count ? join(done, t("这次跳过了 {count} 项。", {count})) : done, skipped: v.skipped, backupId: v.runId};
  }
  if ("ok" in v && (v.cleanedKeys?.length || v.backupPath && v.remainingKeys?.length)) {
    const remaining = v.remainingKeys?.length;
    const done = v.cleanedKeys?.length ? t("已清理 {count} 项。", {count: v.cleanedKeys.length}) : t("已有部分操作写入。");
    const rest = remaining === undefined ? t("其余结果尚未确认。") : t("剩 {count} 项未完成。", {count: remaining});
    return {tone: "warning", text: join(done, rest), skipped: [], code: v.code, backupId: v.runId,
      retry: t(v.code === "LOCK_BUSY" ? "稍后重新检查" : "重新检查")};
  }
  return {...failure(APPLY_CODE_MESSAGES[v.code] ?? UNCONFIRMED), code: v.code};
}

type ApplyResult = {response: ApplyReply | null; latest: CleanupData | null};
const applyJob = {running: false, pending: null as ApplyResult | null, listeners: new Set<(r: boolean, res: ApplyResult | null) => void>()};
function publishApply(running: boolean, result: ApplyResult | null) {
  applyJob.running = running;
  applyJob.pending = result && !applyJob.listeners.size ? result : null;
  for (const listener of applyJob.listeners) listener(running, result);
}

function dateText(v: number, now: number, locale?: UiLocale): string {
  const i18n = resolveUiI18n(locale);
  return new Date(v).toDateString() === new Date(now).toDateString()
    ? i18n.t("今天 {time}", {time: clock(v)})
    : monthDay(v, i18n.locale);
}

function BlockedLine({tokens, item, go}: {tokens: Tokens; item: CleanupBlocked; go?: ScreenProps["go"]}) {
  const {t, locale} = useUiI18n();
  return <View style={{paddingVertical: 8, gap: 4, alignItems: "flex-start"}}>
    <Text style={{color: tokens.colors.foregroundMuted, fontSize: tokens.font.small}}>{blockedText(item, locale)}</Text>
    {item.canOpenSessions && item.reason === "SESSION_START_FAILED" ?
      <PageLink tokens={tokens} go={go} id={SCREEN_IDS.status} page={t("状态与会话")}/> : null}
    <TechnicalDetails tokens={tokens} lines={[item.reason]}/>
  </View>;
}

function PathRecordRow({tokens, at, summary, partial, icon, pathText, feedback, onCopy, onPreview, preview}: {
  tokens: Tokens; at: number; summary: string; partial: boolean; icon?: string;
  pathText: string; feedback: ReturnType<typeof useCopyWithFallback>["feedback"]; onCopy: () => void;
  onPreview: () => void; preview: ReactNode;
}) {
  const {colors} = tokens;
  const {t, locale} = useUiI18n();
  return <View style={{paddingHorizontal: 16, paddingVertical: 12, gap: 6}}>
    <Row gap={icon ? 12 : 10} wrap>
      {icon ? <Glyph name={icon} size={16} color={colors.foregroundMuted}/> : null}
      <Row wrap style={{flex: 1, minWidth: 0}}>
        <Text style={{color: colors.foreground, fontSize: tokens.font.body}}>{monthDay(at, locale)} {clock(at)}</Text>
        <Text style={{color: colors.foregroundMuted, fontSize: tokens.font.small}}>{summary}</Text>
        {partial ? <Pill tokens={tokens} tone="warning" label={t("部分完成")}/> : null}
      </Row>
    </Row>
    <Row wrap>
      <Button tokens={tokens} icon="Eye" label={t("查看备份内容")} onPress={onPreview}/>
      <Button tokens={tokens} variant="ghost" icon="Copy" label={t("复制本机位置")} onPress={onCopy}/>
    </Row>
    {preview}
    <CopyResult tokens={tokens} feedback={feedback}/>
    <TechnicalDetails tokens={tokens} lines={[pathText]}/>
  </View>;
}

function useBackupDetails() {
  const call = useRequested(useBackupPreview());
  const [selection, setSelection] = useState<{id: string; fromOutcome: boolean} | null>(null);
  const inspect = (id: string, fromOutcome = false) => { setSelection({id, fromOutcome}); void call.load({id}); };
  return {selection, inspect, busy: call.busy, result: call.result};
}

function BackupDetails({tokens, result, busy, retry}: {
  tokens: Tokens; result: ExperienceResult<CleanupBackupPreview> | null; busy: boolean; retry: () => void;
}) {
  const {t, locale, dateTimeLocale} = useUiI18n();
  if (busy) return <LoadingState tokens={tokens} label={t("正在读取备份内容…")}/>;
  if (!result) return null;
  if (!result.ok) return <ExperienceError tokens={tokens} title={t("暂时读不到备份内容")} failure={result} retry={retry}/>;
  const {data} = result;
  const details = [data.status, data.id, data.outcome, ...(data.code ? [data.code] : [])];
  if (data.status !== "metadata_verified") return <ErrorState tokens={tokens}
    title={t(data.status === "invalid" ? "这份备份记录有问题" : "这份备份暂时读不到")}
    detail={t("需要恢复时，请先请维护人员核对备份。")} onRetry={retry}>
    <TechnicalDetails tokens={tokens} lines={details}/>
  </ErrorState>;
  const showCount = (n: number | null) => n === null ? t("待确认") : t("{count} 项", {count: n});
  const progress = {done: "清理已完成。", partial: "清理部分完成。", unknown: "清理结果待确认。"};
  return <Notice tokens={tokens} tone="info" title={t("已核对备份记录")}
    detail={t(progress[data.outcome]) + (locale === "en" ? " " : "") + t("恢复前需要检查备份，请联系维护人员。")}>
    <Text style={{color: tokens.colors.foreground}}>{t("已清理 {cleaned} · 计划更新 {updated} · 计划删除 {deleted}", {
      cleaned: showCount(data.cleanedCount), updated: showCount(data.updateCount), deleted: showCount(data.deleteCount),
    })}</Text>
    {data.completedAt === null ? null : <Text style={{color: tokens.colors.foregroundMuted}}>{new Date(data.completedAt).toLocaleString(dateTimeLocale)}</Text>}
    <TechnicalDetails tokens={tokens} lines={details}/>
  </Notice>;
}

function GroupRow({tokens, group, checked, toggle, open, expand, now}: {
  tokens: Tokens; group: Group; checked: boolean; toggle: () => void; open: boolean; expand: () => void; now: number;
}) {
  const {colors} = tokens;
  const {t, locale} = useUiI18n();
  const listSeparator = locale === "en" ? ", " : "、";
  const dates = group.dates.length ? " · " + group.dates.map(d => dateText(d, now, locale)).join(listSeparator) : "";
  const actions = group.items.flatMap(item => item.actions);
  const changes = [...new Set(actions.map(action => action.operation))]
    .map(action => t(action === "update" ? "会更新记录" : "会删除记录")).join(listSeparator);
  const title = t(CLEANUP_TITLES[group.kind]);
  const disclosure = t(open ? "收起变化" : "查看本次变化");
  return <View>
    <Row gap={12} wrap style={{paddingHorizontal: 16, paddingVertical: 12}}>
      <Checkbox tokens={tokens} checked={checked} onToggle={toggle} label={title}/>
      <Pressable onPress={toggle} style={{flex: 1, minWidth: 0, gap: 2}}>
        <Text numberOfLines={1} style={{color: colors.foreground, fontSize: tokens.font.body}}>{title}</Text>
        <Text style={{color: colors.foregroundMuted, fontSize: tokens.font.tiny}}>{t("{count} 项", {count: group.count})}{dates} · {changes}</Text>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityState={{expanded: open}} accessibilityLabel={disclosure} onPress={expand}
        style={{flexDirection: "row", alignItems: "center", gap: 2, paddingHorizontal: 6, paddingVertical: 4, flexShrink: 0}}>
        <Text style={{color: colors.foregroundMuted, fontSize: tokens.font.small}}>{disclosure}</Text>
        <Glyph name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted}/>
      </Pressable>
    </Row>
    {open ? <View style={{paddingLeft: 46, paddingRight: 16, paddingBottom: 12, gap: 4}}>
      <Text style={{color: colors.foreground}}>{changes}</Text>
      <TechnicalDetails tokens={tokens} lines={[group.kind, ...actions.map(action =>
        [action.operation, action.action, action.relativePath, ...(action.removedFields ?? [])].join(" · "))]}/>
    </View> : null}
  </View>;
}

type CleanupConfirmation = {
  reviewHash: string; selectedKeys: string[]; remaining: number; updates: number; deletes: number; groups: string[];
};

function confirmBatch(cleanup: CleanupData, keys: string[]): CleanupConfirmation {
  const selectedKeys = keys.slice(0, 500), selected = new Set(selectedKeys);
  const groups = cleanup.groups.filter(group => group.items.some(item => selected.has(item.key)));
  const actions = groups.flatMap(group => group.items.filter(item => selected.has(item.key)).flatMap(item => item.actions));
  const updates = actions.filter(action => action.operation === "update").length;
  return {reviewHash: cleanup.reviewHash, selectedKeys, remaining: keys.length - selectedKeys.length,
    groups: groups.map(group => CLEANUP_TITLES[group.kind]), updates, deletes: actions.length - updates};
}

function CleanupPage({theme, layout, go}: ScreenProps) {
  const tokens = useTokens(theme), {colors} = tokens;
  const {t, locale} = useUiI18n();
  const preview = useRpc(cleanupPreviewRpc), apply = useRpc(cleanupApplyRpc);
  const loadPreview = useCallback(async (fresh: boolean) => {
    const model = await preview(fresh ? {refresh: true} : {});
    return "groups" in model ? model : null;
  }, [preview]);
  const {data: cleanup, busy, failed, load: refresh, adopt} = useLatestLoad(loadPreview, [false]);
  const [selected, setSelected] = useState<string[] | null>(null);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [blockedOpen, setBlockedOpen] = useState(false);
  const [confirm, setConfirmState] = useState<CleanupConfirmation | null>(null);
  const confirmation = useRef<CleanupConfirmation | null>(null);
  const setConfirm = (next: CleanupConfirmation | null) => { confirmation.current = next; setConfirmState(next); };
  const [applying, setApplying] = useState(applyJob.running);
  const [result, setResult] = useState<ApplyResult | null>(null);
  const outcome = result ? applyMessage(result.response, locale) : null;
  const {feedback: copyFeedback, copy} = useCopyWithFallback();
  const backup = useBackupDetails();
  const diagnostic = useDiagnosticCopy();
  const now = Date.now();

  const receive = useCallback((running: boolean, res: ApplyResult | null) => {
    setApplying(running);
    if (res) {
      if (confirmation.current && confirmation.current.reviewHash !== res.latest?.reviewHash) confirmation.current = null;
      setResult(res); adopt(res.latest);
    }
  }, [adopt]);

  useEffect(() => {
    applyJob.listeners.add(receive);
    const pending = applyJob.pending;
    applyJob.pending = null;
    receive(applyJob.running, pending);
    return () => { applyJob.listeners.delete(receive); };
  }, [receive]);

  useEffect(() => {
    if (!cleanup) return;
    setSelected(old => old === null ? cleanup.groups.map(g => g.kind) : old.filter(k => cleanup.groups.some(g => g.kind === k)));
  }, [cleanup]);

  const keys = cleanup?.groups.filter(g => selected?.includes(g.kind)).flatMap(g => g.items.map(i => i.key)) ?? [];
  const confirmationStale = confirm !== null && (confirmation.current !== confirm || confirm.reviewHash !== cleanup?.reviewHash);
  const confirmationDisabled = busy || confirmationStale;
  const toggle = (list: string[] | null, kind: string) => list?.includes(kind) ? list.filter(v => v !== kind) : [...(list ?? []), kind];
  const recheck = () => { setConfirm(null); return refresh(true); };

  async function inspect() {
    const latest = await recheck();
    if (latest) setExpanded(latest.groups.filter(g => selected?.includes(g.kind)).map(g => g.kind));
  }

  async function perform() {
    if (!confirm || confirmation.current !== confirm || confirmationDisabled || applyJob.running) return;
    publishApply(true, null); setConfirm(null); setResult(null);
    let response: ApplyReply | null;
    try {
      response = await apply({reviewHash: confirm.reviewHash, selectedKeys: confirm.selectedKeys});
    } catch { response = null; }
    let latest: CleanupData | null = null;
    try { const m = await preview({refresh: true}); latest = "groups" in m ? m : null; } catch {}
    publishApply(false, {response, latest});
  }

  function showOutcome(result: Outcome) {
    const id = result.backupId;
    return <Notice tokens={tokens} tone={result.tone} title={result.text}>
      {result.skipped.map((item, i) => <BlockedLine key={i} tokens={tokens} item={item} go={go}/>)}
      <Row wrap>
        {id ? <Button tokens={tokens} label={t("查看本次备份内容")} onPress={() => backup.inspect(id, true)}/> : null}
        {result.retry ? <Button tokens={tokens} label={result.retry} busy={busy} onPress={() => void recheck()}/> : null}
      </Row>
      {id && backup.selection?.id === id && backup.selection.fromOutcome ? <BackupDetails tokens={tokens}
        busy={backup.busy} result={backup.result} retry={() => backup.inspect(id, true)}/> : null}
      <TechnicalDetails tokens={tokens} lines={result.code ? [result.code] : []}/>
    </Notice>;
  }

  function showConfirmation(confirm: CleanupConfirmation) {
    const close = () => setConfirm(null);
    const props = {
      confirm: {label: t("清理"), icon: "Trash2", busy: applying, disabled: confirmationDisabled, onConfirm: () => void perform()},
      children: <>
        {confirmationDisabled ? <Text accessibilityRole="alert" style={{color: colors.foreground}}>{
          t(confirmationStale ? "记录已有变化，请取消后重新确认。" : "正在重新检查记录，请稍候。")
        }</Text> : null}
        <Text style={{color: colors.foreground, fontSize: tokens.font.body}}>
          {confirm.groups.map(group => t(group)).join(locale === "en" ? ", " : "、")}
        </Text>
        <Text style={{color: colors.foreground, fontSize: tokens.font.body}}>{
          t("计划更新 {updates} 处，删除 {deletes} 处。清理前会保存受影响的记录，供恢复前核对。", {
            updates: confirm.updates, deletes: confirm.deletes,
          })
        }</Text>
        {confirm.remaining ? <Text style={{color: colors.foregroundMuted, fontSize: tokens.font.small}}>{
          t("剩 {count} 项待重新检查。", {count: confirm.remaining})
        }</Text> : null}
      </>,
    };
    if (locale === "zh-CN") {
      return <ConfirmDialog tokens={tokens} title={`本次清理 ${confirm.selectedKeys.length} 项？`} onClose={close} {...props}/>;
    }
    return <ConfirmDialog tokens={tokens} title={t("本次清理 {count} 项？", {count: confirm.selectedKeys.length})} onClose={close} {...props}/>;
  }

  if (busy && !cleanup) return <LoadingFrame theme={theme} layout={layout} tokens={tokens} label={t("正在检查旧记录…")}/>;
  if (!cleanup) {
    return <Frame theme={theme} layout={layout}>
      {outcome ? showOutcome(outcome) : null}
      <ErrorState tokens={tokens} title={t(failed ? "暂时读不到要清理的记录" : "正在检查…")}
        detail={t("稍后再试一次；如果一直这样，请重开 Paseo。")} onRetry={() => void recheck()} retryLabel={t("重新检查")}/>
    </Frame>;
  }
  const blockedCount = cleanup.blocked.reduce((s, i) => s + i.count, 0);
  const allSelected = cleanup.groups.every(g => selected?.includes(g.kind));
  const history = [...cleanup.history].sort((l, r) => r.completedAt - l.completedAt);

  return <Frame theme={theme} layout={layout}>
    {outcome ? showOutcome(outcome) : null}
    {cleanup.cleanableCount ? <Notice tokens={tokens} tone="info" title={t("发现 {count} 项可清理的旧记录", {count: cleanup.cleanableCount})}>
      <Row wrap><Button tokens={tokens} icon="Eye" label={t("查看本次变化")} disabled={applying || busy} onPress={() => void inspect()}/></Row>
    </Notice> : null}
    <Section title={t("要清理的记录")} trailing={
      <Button tokens={tokens} variant="ghost" label={t("重新检查")} icon="RefreshCw" disabled={applying} busy={busy} onPress={() => void recheck()}/>
    }>
      {cleanup.groups.length ? <View style={{gap: 12}}>
        <NativeCard tokens={tokens}>
          <Row gap={12} style={{paddingHorizontal: 16, paddingVertical: 10, backgroundColor: tokens.hover}}>
            <Checkbox tokens={tokens} checked={allSelected} label={t("全选")}
              onToggle={() => { setConfirm(null); setSelected(allSelected ? [] : cleanup.groups.map(g => g.kind)); }}/>
            <Text style={{flex: 1, color: colors.foregroundMuted, fontSize: tokens.font.small}}>{t("已选 {count} 项", {count: keys.length})}</Text>
          </Row>
          {cleanup.groups.map(group => <GroupRow key={group.kind} tokens={tokens} group={group} now={now}
            checked={!!selected?.includes(group.kind)} toggle={() => { setConfirm(null); setSelected(old => toggle(old, group.kind)); }}
            open={expanded.includes(group.kind)} expand={() => setExpanded(old => toggle(old, group.kind))}/>)}
        </NativeCard>
        <Row wrap>
          <Button tokens={tokens} variant="primary" icon="Trash2" label={t("清理选中的 {count} 项", {count: Math.min(500, keys.length)})}
            busy={applying} disabled={!keys.length || busy} onPress={() => setConfirm(confirmBatch(cleanup, keys))}/>
        </Row>
        {confirm ? showConfirmation(confirm) : null}
      </View> : <CardEmpty tokens={tokens} icon="Inbox" title={t("本次没发现可清理的旧记录")}/>}
    </Section>
    {cleanup.blocked.length ? <Card tokens={tokens}>
      <Disclosure tokens={tokens} dot="warning" title={t("另有 {count} 条暂时不能清理", {count: blockedCount})} open={blockedOpen}
        onToggle={() => setBlockedOpen(!blockedOpen)}
        trailing={<Text style={{color: colors.foregroundMuted, fontSize: tokens.font.small}}>{t(blockedOpen ? "收起" : "看原因")}</Text>}/>
      {blockedOpen ? <View style={{paddingLeft: 24, gap: 8}}>
        {cleanup.blocked.map((item, i) => <BlockedLine key={i} tokens={tokens} item={item} go={go}/>)}
        {cleanup.blocked.some(item => item.reason === "NEEDS_MANUAL_REVIEW") ? <DiagnosticCopy tokens={tokens} action={diagnostic}/> : null}
      </View> : null}
    </Card> : null}
    <Section title={t("清理记录")}>
      {history.length ? <NativeCard tokens={tokens}>
        {history.map(entry => <PathRecordRow key={entry.id} tokens={tokens} at={entry.completedAt}
          summary={t("清理 {count} 项", {count: entry.cleanedCount})} partial={entry.status === "partial"}
          pathText={entry.backupPath} feedback={copyFeedback?.id === entry.id ? copyFeedback : null}
          onCopy={() => void copy(entry.id, entry.backupPath, "已复制备份位置", "请选中并复制备份位置")}
          onPreview={() => backup.inspect(entry.id)} preview={backup.selection?.id === entry.id && !backup.selection.fromOutcome
            ? <BackupDetails tokens={tokens} busy={backup.busy} result={backup.result} retry={() => backup.inspect(entry.id)}/> : null}/>)}
      </NativeCard> : <CardEmpty tokens={tokens} icon="History" title={t("还没有读到清理记录")} detail={t("清理完成后，可在这里查看备份。")}/>}
    </Section>
  </Frame>;
}

export const CleanupScreen = withUiI18n(CleanupPage);

export const ROLLBACK_COMMAND = "node deploy/hot-update.mjs --check --rollback";

const ROLLBACK_TEXT: Record<RollbackPreview["state"], {title: string; detail: string}> = {
  candidate: {title: "已找到上一版插件", detail: "请在与当前安装匹配的源码目录运行检查命令，核对技术详情里的退回目标。"},
  already_target: {title: "当前已是目标版本", detail: "请重新检查插件是否恢复。"},
  offline_only: {title: "只能离线退回", detail: "请联系维护人员，先用部署工具预览离线退回。"},
  unavailable: {title: "没有可退回的上一版", detail: "请在更新记录里核对已安装的版本。"},
  unknown: {title: "暂时确认不了退回目标", detail: "请重新检查。仍无法确认时，请核对更新记录。"},
};

function RollbackDetails({tokens, request, commit, retry, onCopy, feedback}: {
  tokens: Tokens; request: {busy: boolean; result: ExperienceResult<RollbackPreview> | null}; commit: string | null;
  retry: () => void; onCopy: () => void; feedback: ReturnType<typeof useCopyWithFallback>["feedback"];
}) {
  const {t} = useUiI18n();
  if (request.busy) return <LoadingState tokens={tokens} label={t("正在查看退回目标…")}/>;
  if (!request.result) return null;
  if (!request.result.ok) return <ExperienceError tokens={tokens} title={t("暂时确认不了退回目标")} failure={request.result} retry={retry}/>;
  const {data} = request.result;
  const mismatch = commit !== null && data.currentCommit !== null && commit !== data.currentCommit;
  const state = mismatch ? "unknown" : data.state;
  const copyAllowed = state === "candidate";
  const {title, detail} = ROLLBACK_TEXT[state];
  const unknown = t("未知");
  return <Notice tokens={tokens} tone={state === "unknown" ? "warning" : "info"} title={t(title)} detail={t(detail)}>
    <Row wrap>
      {copyAllowed ? <Button tokens={tokens} icon="Copy" label={t("复制检查命令")} onPress={onCopy}/> : null}
      <Button tokens={tokens} variant="ghost" label={t("重新检查退回目标")} onPress={retry}/>
    </Row>
    {copyAllowed ? <CopyResult tokens={tokens} feedback={feedback}/> : null}
    <TechnicalDetails tokens={tokens} lines={[
      t("当前提交 {commit}", {commit: data.currentCommit ?? unknown}), t("目标提交 {commit}", {commit: data.targetCommit ?? unknown}),
      `${data.state} · ${data.source}`, ...(data.code ? [data.code] : []),
      t("检查时间 {time}", {time: new Date(data.checkedAt).toISOString()}),
      ...(mismatch ? [t("版本页与退回预览的当前提交不同")] : []),
    ]}/>
  </Notice>;
}

function HistoryRow({tokens, entry, now}: {tokens: Tokens; entry: VersionHistoryEntry; now: number}) {
  const {colors} = tokens, rollback = entry.action === "rollback", tone = tokens.tones[rollback ? "warning" : "info"];
  const {t, locale} = useUiI18n(), unknown = t("未知");
  return <Row gap={12} style={{paddingHorizontal: 16, paddingVertical: 12}}>
    <View style={{
      width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: tone.background,
    }}>
      <Glyph name={rollback ? "Undo2" : "ArrowUp"} size={14} color={tone.foreground}/>
    </View>
    <View style={{flex: 1, minWidth: 0, gap: 2}}>
      <Text numberOfLines={1} style={{color: colors.foreground, fontSize: tokens.font.body}}>
        {t(rollback ? "退回插件版本" : "更新插件版本")}
      </Text>
      <TechnicalDetails tokens={tokens} lines={[
        t("从 {commit}", {commit: entry.fromCommit ?? unknown}), t("到 {commit}", {commit: entry.toCommit ?? unknown}),
      ]}/>
    </View>
    <Text style={{color: colors.foregroundMuted, fontSize: tokens.font.small, flexShrink: 0}}>{relativeTime(entry.at, now, locale)}</Text>
  </Row>;
}

function RecordSection<T>({tokens, title, items, errorTitle, emptyIcon, emptyTitle, emptyDetail, onRetry, renderItems}: {
  tokens: Tokens; title: string; items: T[] | null; errorTitle: string; emptyIcon: string; emptyTitle: string;
  emptyDetail: string; onRetry: () => void; renderItems: (list: T[]) => ReactNode;
}) {
  return <Section title={title}>
    {items === null ? <ErrorState tokens={tokens} title={errorTitle} onRetry={onRetry}/>
      : items.length ? <NativeCard tokens={tokens}>{renderItems(items)}</NativeCard>
      : <CardEmpty tokens={tokens} icon={emptyIcon} title={emptyTitle} detail={emptyDetail}/>}
  </Section>;
}

function VersionsPage({theme, layout}: ScreenProps) {
  const tokens = useTokens(theme), {colors} = tokens, compact = !!layout?.compact;
  const {t, locale, dateTimeLocale} = useUiI18n();
  const read = useRpc(versionsRpc);
  const loadVersions = useCallback(async (): Promise<VersionsData | null> => {
    const r = await read({}); return "commit" in r ? r : null;
  }, [read]);
  const {data, busy, failed, load: refresh} = useLatestLoad(loadVersions, []);
  const compatibility = useRequested(useCompatibility());
  const rollback = useRequested(useRollbackPreview());
  const backup = useBackupDetails();
  const diagnostic = useDiagnosticCopy();
  const {feedback: copyFeedback, clear: clearCopy, copy} = useCopyWithFallback();
  const refreshRollback = () => { clearCopy(); void rollback.load({}); };
  const now = Date.now();

  if (busy && !data) return <LoadingFrame theme={theme} layout={layout} tokens={tokens} label={t("正在读取版本信息…")}/>;
  if (!data) {
    return <Frame theme={theme} layout={layout}>
      <ErrorState tokens={tokens} title={t(failed ? "读不到版本信息" : "正在读取…")}
        detail={t("稍后再试一次；如果一直这样，请重启 Paseo。")} onRetry={() => void refresh()}/>
    </Frame>;
  }
  const installedAt = data.installedAt.value, commit = data.commit.value;
  const plugin = diagnostic.result?.ok ? diagnostic.result.data.plugin : null;
  const version = plugin?.commit && plugin.commit === commit ? plugin.version : null;
  const versionLabel = version ?? (commit === null ? t("版本号暂不可读") : t("已安装版本（{commit}）", {commit: commit.slice(0, 7)}));
  const ready = data.hotUpgradeReady === true;
  const muted = {color: colors.foregroundMuted, fontSize: tokens.font.small};

  return <Frame theme={theme} layout={layout}>
    <View style={{flexDirection: compact ? "column" : "row", gap: 12}}>
      <View style={{flex: 1}}><Card tokens={tokens}>
        <Text style={muted}>{t("当前版本")}</Text>
        <Text style={{color: colors.foreground, fontSize: 20, fontWeight: "600"}}>{versionLabel}</Text>
        <Text style={muted}>{installedAt !== null
          ? t("安装于 {time}", {time: new Date(installedAt).toLocaleString(dateTimeLocale)})
          : t("读不到安装时间")}</Text>
        <TechnicalDetails tokens={tokens} lines={[
          data.commit.reason ?? t("当前提交 {commit}", {commit: commit ?? t("未知")}),
          ...(data.installedAt.reason ? [data.installedAt.reason] : []),
          ...(data.latestChange.reason ? [data.latestChange.reason] : [data.latestChange.value]),
        ]}/>
      </Card></View>
      <View style={{flex: 1}}><Card tokens={tokens}>
        <Text style={muted}>{t("在线更新")}</Text>
        <Text style={{color: colors.foreground, fontSize: tokens.font.body, fontWeight: "500"}}>
          {t(ready ? "可在 Paseo 插件页点「更新」。" : "在线更新暂不可用。请关闭 Paseo 后，通过部署工具更新。")}
        </Text>
      </Card></View>
    </View>
    <Section title={t("插件版本退回")}>
      <Card tokens={tokens}>
        <Row wrap><Button tokens={tokens} label={t("查看退回目标")} icon="Eye" busy={rollback.busy} onPress={refreshRollback}/></Row>
        <RollbackDetails tokens={tokens} request={rollback} commit={commit} retry={refreshRollback}
          onCopy={() => void copy("rollback", ROLLBACK_COMMAND, "已复制检查命令", "请选中并复制退回命令")}
          feedback={copyFeedback?.id === "rollback" ? copyFeedback : null}/>
      </Card>
    </Section>
    <Section title={t("兼容情况")}>
      {compatibility.result || compatibility.busy ? null : <Row wrap><Button tokens={tokens} label={t("查看兼容情况")}
        onPress={() => void compatibility.load({})}/></Row>}
      <CompatibilityPanel tokens={tokens} request={compatibility} refresh={() => void compatibility.load({refresh: true})}
        recovery={<Text style={muted}>{t("请联系维护人员检查 Paseo。插件出现问题时，可先查看上方的退回目标。")}</Text>}/>
      <DiagnosticCopy tokens={tokens} action={diagnostic}/>
    </Section>
    <RecordSection tokens={tokens} title={t("更新记录")} items={data.history ? data.history.value : []}
      errorTitle={t("读不到更新记录")} emptyIcon="History" emptyTitle={t("还没有更新记录")}
      emptyDetail={installedAt !== null ? t("{date} 装上之后还没有更新过。", {date: monthDay(installedAt, locale)}) : t("以后每次更新或退回都会记在这里。")}
      onRetry={() => void refresh()}
      renderItems={list => list.map((e, i) => <HistoryRow key={e.at + e.action + i} tokens={tokens} entry={e} now={now}/>)}/>
    <RecordSection tokens={tokens} title={t("清理前备份")} items={data.backups.value}
      errorTitle={t("读不到备份记录")} emptyIcon="Archive" emptyTitle={t("还没有备份")}
      emptyDetail={t("清理旧记录前会自动备份，备份会列在这里。")} onRetry={() => void refresh()}
      renderItems={list => list.map(e => <PathRecordRow key={e.id} tokens={tokens} at={e.createdAt}
        summary={t("清理前备份 · {count} 项", {count: e.itemCount})} partial={e.status === "partial"} icon="Archive"
        pathText={e.path} feedback={copyFeedback?.id === `backup:${e.id}` ? copyFeedback : null}
        onCopy={() => void copy(`backup:${e.id}`, e.path, "已复制备份位置", "请选中并复制备份位置")}
        onPreview={() => backup.inspect(e.id)} preview={backup.selection?.id === e.id
          ? <BackupDetails tokens={tokens} busy={backup.busy} result={backup.result} retry={() => backup.inspect(e.id)}/> : null}/>)}/>
  </Frame>;
}

export const VersionsScreen = withUiI18n(VersionsPage);
