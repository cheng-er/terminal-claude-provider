import {useCallback, useEffect, useRef, useState, type ReactNode} from "react";
import {Pressable, Text, View} from "react-native";
import {useRpc} from "@getpaseo/plugin/client";
import {overviewRpc, type OverviewData} from "../shared/admin-contract";
import {cleanupPreviewRpc} from "../shared/cleanup-contract";
import {runtimeDiagnosticsRpc, runtimeSettingsRpc} from "../shared/settings-contract";
import {sessionsArchiveBlockersRpc, sessionsArchiveRpc, sessionsListRpc, type SessionItem} from "../shared/sessions-contract";
import {resolveUiI18n, SetupGuide, useCompatibility, useUiI18n, withUiI18n, type UiI18n, type UiLocale} from "./experience-client";
import type {Tokens, Tone} from "./theme-tokens";
import {
  Button, Card, CardEmpty, CompatibilityPanel, ConfirmDialog, ConnectionError, DiagnosticCopy, ErrorState, Frame,
  InfoRow, LoadingState, NativeCard, Notice, PageLink, Pill, Row, SCREEN_IDS, Section, TechnicalDetails, duration,
  relativeTime, useDiagnosticCopy, useRequested, useTokens, type ScreenProps,
} from "./ui-kit";

const FAULTS = [
  ["SERVICE_DOWN", "后台服务已停止", "refresh"],
  ["PROVIDER_UNAVAILABLE", "插件文件缺失或读不到", "repair"],
  ["CLAUDE_UNUSABLE", "Claude 未就绪", "settings"],
  ["SERVICE_STATUS_UNAVAILABLE", "暂时读不到后台状态", "refresh"],
] as const;
const FILTERS = {all: "全部", running: "运行中", problems: "有问题"} as const;
type Filter = keyof typeof FILTERS;
const FILTER_KEYS: readonly Filter[] = ["all", "running", "problems"];
const STATES: Record<SessionItem["state"], {tone: Tone; label: string}> = {
  running: {tone: "success", label: "运行中"},
  failed: {tone: "danger", label: "终端没启动"},
  leftover: {tone: "warning", label: "已移走"},
};
const titleOf = (item: SessionItem, t: UiI18n["t"]) =>
  item.title ?? t(item.state === "leftover" ? "会话已移走" : "未命名会话");

type SetupState = "preview" | "succeeded" | "dismissed";
const dismissSetupNotice = (state: SetupState): SetupState => state === "succeeded" ? "dismissed" : state;

export function healthSummary(data: OverviewData | null, failed: boolean, locale?: UiLocale) {
  const {t} = resolveUiI18n(locale);
  const untested = data && (data.paseo.version === null || !data.paseo.tested || data.reasons.includes("PASEO_UNTESTED"));
  const compatibility = untested ? t(data.paseo.version ? "这个 Paseo 版本还在验证" : "读不到 Paseo 版本") : null;
  const fault = FAULTS.find(([code]) => data?.reasons.includes(code));
  if (fault) return {tone: "danger" as const, title: t(fault[1]), action: fault[2], compatibility};
  if (!data) return {tone: failed ? "danger" as const : "neutral" as const, title: t(failed ? "暂时读不到运行状态" : "正在检查…"), action: "refresh" as const, compatibility: null};
  if (data.service.running !== true) return {tone: "danger" as const,
    title: t(data.service.running === false ? "后台服务已停止" : "暂时读不到后台状态"), action: "refresh" as const, compatibility};
  if (compatibility) return {tone: "warning" as const, title: compatibility, action: "compatibility" as const, compatibility: null};
  return {tone: "success" as const, title: t("后台服务正在运行"), action: "refresh" as const, compatibility: null};
}

function HealthStrip({tokens, data, failed, readCode, busy, reload, go, inspectCompatibility, checkingCompatibility}: {
  tokens: Tokens; data: OverviewData | null; failed: boolean; readCode: string | null; busy: boolean; reload: () => void;
  go?: ScreenProps["go"]; inspectCompatibility: () => void; checkingCompatibility: boolean;
}) {
  const {locale, t} = useUiI18n();
  const summary = healthSummary(data, failed, locale);
  const [repairOpen, setRepairOpen] = useState(false);
  return <Notice tokens={tokens} tone={summary.tone} title={summary.title}>
    {summary.compatibility ? <Text style={{color: tokens.colors.foregroundMuted}}>{summary.compatibility}</Text> : null}
    <Row wrap>
      {summary.action === "compatibility" ? <Button tokens={tokens} label={t("查看兼容情况")} onPress={inspectCompatibility} busy={checkingCompatibility}/>
        : summary.action === "settings" ? <PageLink tokens={tokens} go={go} id={SCREEN_IDS.settings} page={t("设置")} label={t("打开设置")}/>
        : summary.action === "repair" ? <Button tokens={tokens} label={t("查看修复步骤")} expanded={repairOpen} onPress={() => setRepairOpen(!repairOpen)}/>
        : <Button tokens={tokens} label={t("重新检查")} icon="RefreshCw" busy={busy} onPress={reload}/>}
    </Row>
    {summary.action === "repair" && repairOpen ? <Text style={{color: tokens.colors.foreground}}>
      {t("重开 Paseo 后重新检查。仍然报错时，请在「版本与更新」核对安装记录，或复制诊断摘要交给维护人员。")}
    </Text> : null}
    <TechnicalDetails tokens={tokens} lines={data ? [
      ...data.reasons, t("概览状态 {status}", {status: data.status}),
      t("Paseo 版本 {version}（来自运行概览）", {version: data.paseo.version ?? t("未知")}),
      t("Claude 版本 {version}", {version: data.claude.version ?? t("未知")}),
      t("插件提交 {commit}", {commit: data.plugin.commit ?? t("未知")}),
      t("检查时间 {time}", {time: new Date(data.checkedAt).toLocaleString(locale)}),
    ] : readCode ? [t(readCode)] : []}/>
  </Notice>;
}

function FilterChips({tokens, filter, setFilter, counts}: {
  tokens: Tokens; filter: Filter; setFilter: (v: Filter) => void; counts: Record<Filter, number>;
}) {
  const {t} = useUiI18n();
  const {colors} = tokens;
  return <View accessibilityRole="tablist" style={{flexDirection: "row", gap: 6, flexWrap: "wrap"}}>
    {FILTER_KEYS.map(key => {
      const active = filter === key, label = `${t(FILTERS[key])} ${counts[key]}`;
      return <Pressable key={key} accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{selected: active}}
        onPress={() => setFilter(key)} style={{paddingHorizontal: 12, minHeight: 28, justifyContent: "center",
          borderRadius: tokens.radius.pill, borderWidth: 1,
          borderColor: active ? colors.accent : colors.border, backgroundColor: active ? tokens.selected : "transparent"}}>
        <Text numberOfLines={1} style={{color: active ? colors.foreground : colors.foregroundMuted,
          fontSize: tokens.font.small, fontWeight: active ? "600" : "400"}}>{label}</Text>
      </Pressable>;
    })}
  </View>;
}

type RowActions = {
  tokens: Tokens; now: number; blockedIds: Set<string> | null; archiving: boolean;
  open: ((item: SessionItem) => void) | null; archive: (item: SessionItem) => void; go?: ScreenProps["go"];
};

function Actions({item, tokens, blockedIds, archiving, open, archive, go}: RowActions & {item: SessionItem}) {
  const {t} = useUiI18n();
  if (item.state === "running") {
    return open && item.agentRef ? <Button tokens={tokens} label={t("打开")} icon="ExternalLink" onPress={() => open(item)}/> : null;
  }
  if (item.state === "failed") return <Button tokens={tokens} label={t("收起失败会话")} icon="Archive" onPress={() => archive(item)}
    disabled={archiving || !blockedIds || blockedIds.has(item.id)}/>;
  return <PageLink tokens={tokens} go={go} id={SCREEN_IDS.cleanup} page={t("清理与维护")} label={t("去清理")}/>;
}

const rowHint = (item: SessionItem, {blockedIds, open}: RowActions) =>
  blockedIds?.has(item.id) ? "请先在 Paseo 处理这个会话的子会话。"
    : item.state === "running" ? (!open || !item.agentRef ? "请在 Paseo 会话列表里打开。" : item.terminalVisible === true ? "终端窗口可见" : null)
    : item.state === "leftover" ? "会话已移走，仍留有旧记录。" : null;

function SessionList({items, compact, tokens, now, confirmingId, confirmation, ...actions}: RowActions & {
  items: SessionItem[]; compact: boolean; confirmingId?: string; confirmation: ReactNode;
}) {
  const {locale, t} = useUiI18n();
  const {colors} = tokens, muted = (size: number) => ({color: colors.foregroundMuted, fontSize: size});
  const titleStyle = (item: SessionItem, weight: "500" | "600") => ({
    color: item.title ? colors.foreground : colors.foregroundMuted, fontSize: tokens.font.body, fontWeight: weight,
  });
  if (compact) {
    return <View style={{gap: 10}}>
      {items.map(item => {
        const state = STATES[item.state], hint = rowHint(item, {...actions, tokens, now});
        return <Card key={item.id} tokens={tokens}>
          <Row>
            <Text numberOfLines={1} style={{flex: 1, ...titleStyle(item, "600")}}>{titleOf(item, t)}</Text>
            <Pill tokens={tokens} tone={state.tone} label={t(state.label)}/>
          </Row>
          <TechnicalDetails tokens={tokens} lines={[item.state, ...(item.cwd ? [item.cwd] : [])]}/>
          {hint ? <Text style={muted(tokens.font.tiny)}>{t(hint)}</Text> : null}
          <Row wrap>
            <Text style={{flex: 1, ...muted(tokens.font.small)}}>{t("最近活动")} {relativeTime(item.lastActivityAt ?? item.startedAt, now, locale)}</Text>
            <Actions item={item} tokens={tokens} now={now} {...actions}/>
          </Row>
          {confirmingId === item.id ? confirmation : null}
        </Card>;
      })}
    </View>;
  }
  const head = {...muted(tokens.font.tiny), fontWeight: "500" as const};
  const stateWidth = locale === "en" ? 120 : 96;
  const actionWidth = locale === "en" ? 164 : 144;
  return <NativeCard tokens={tokens}><View style={{width: "100%"}}>
    <Row gap={12} style={{paddingHorizontal: 16, paddingVertical: 10, backgroundColor: tokens.hover}}>
      <Text style={{...head, flex: 1}}>{t("会话")}</Text>
      <Text style={{...head, width: stateWidth}}>{t("状态")}</Text>
      <Text style={{...head, width: 108}}>{t("最近活动")}</Text>
      <Text style={{...head, width: actionWidth, textAlign: "right"}}>{t("操作")}</Text>
    </Row>
    {items.map(item => {
      const state = STATES[item.state], hint = rowHint(item, {...actions, tokens, now});
      return <View key={item.id}>
        <Row gap={12} style={{paddingHorizontal: 16, paddingVertical: 12, borderTopWidth: 1, borderColor: colors.border, minHeight: 60}}>
          <View style={{flex: 1, minWidth: 0, gap: 3}}>
            <Text numberOfLines={1} style={titleStyle(item, "500")}>{titleOf(item, t)}</Text>
            {hint ? <Text style={muted(tokens.font.tiny)}>{t(hint)}</Text> : null}
            <TechnicalDetails tokens={tokens} lines={[item.state, ...(item.cwd ? [item.cwd] : [])]}/>
          </View>
          <View style={{width: stateWidth}}><Pill tokens={tokens} tone={state.tone} label={t(state.label)}/></View>
          <Text numberOfLines={1} style={{width: 108, ...muted(tokens.font.small)}}>
            {relativeTime(item.lastActivityAt ?? item.startedAt, now, locale)}
          </Text>
          <View style={{width: actionWidth, alignItems: "flex-end"}}><Actions item={item} tokens={tokens} now={now} {...actions}/></View>
        </Row>
        {confirmingId === item.id ? confirmation : null}
      </View>;
    })}
  </View></NativeCard>;
}

function Environment({tokens, data, busy, cleanable, now, go, compact}: {
  tokens: Tokens; data: OverviewData | null; busy: boolean; cleanable: number | null; now: number;
  go?: ScreenProps["go"]; compact: boolean;
}) {
  const {locale, t} = useUiI18n();
  const labelWidth = locale === "en" ? 124 : compact ? 72 : 104, dash = busy ? "—" : t("读取失败");
  const service = data?.service, paseo = data?.paseo, claude = data?.claude;
  const rows = [
    {label: "Paseo", value: paseo ? t(paseo.tested ? "版本已测试" : "版本待验证") : dash},
    {label: "Claude", value: claude ? t(claude.usable ? "程序已就绪" : "程序未就绪") : dash},
    {label: t("后台服务"), value: !service ? dash : t(service.running === null ? "读不到状态" : !service.running ? "没有运行" : "运行中"),
      detail: service?.running && service.since !== null ? t("已持续 {duration}", {duration: duration(service.since, now, locale)}) : null},
    {label: t("插件版本"), value: <PageLink tokens={tokens} go={go} id={SCREEN_IDS.versions} page={t("版本与更新")}/>},
    {label: t("待清理"), value: cleanable === null ? "—" : cleanable === 0 ? t("没有") : t("{count} 项", {count: cleanable}),
      trailing: cleanable ? <PageLink tokens={tokens} go={go} id={SCREEN_IDS.cleanup} page={t("清理与维护")} label={t("去清理")}/> : null},
  ];
  return <NativeCard tokens={tokens}>
    {rows.map(r => (
      <InfoRow key={r.label} tokens={tokens} labelWidth={labelWidth}
        label={r.label} value={r.value} detail={r.detail} trailing={r.trailing}/>
    ))}
  </NativeCard>;
}

function StatusScreen({theme, layout, navigation, go}: ScreenProps) {
  const {locale, t} = useUiI18n();
  const tokens = useTokens(theme), compact = !!layout?.compact;
  const readOverview = useRpc(overviewRpc), list = useRpc(sessionsListRpc), readBlockers = useRpc(sessionsArchiveBlockersRpc);
  const archiveRpc = useRpc(sessionsArchiveRpc), preview = useRpc(cleanupPreviewRpc);
  const readSettings = useRpc(runtimeSettingsRpc.read), readDiagnostics = useRpc(runtimeDiagnosticsRpc);
  const compatibility = useRequested(useCompatibility());
  const diagnostic = useDiagnosticCopy();
  const [rpcDown, setRpcDown] = useState(false);
  const [data, setData] = useState<OverviewData | null>(null);
  const [overviewBusy, setOverviewBusy] = useState(true);
  const [overviewFailed, setOverviewFailed] = useState(false);
  const [overviewCode, setOverviewCode] = useState<string | null>(null);
  const [items, setItems] = useState<SessionItem[] | null>(null);
  const [sessionsBusy, setSessionsBusy] = useState(true);
  const [blockedIds, setBlockedIds] = useState<Set<string> | null>(null);
  const [cleanable, setCleanable] = useState<number | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState<SessionItem | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [archiveFeedback, setArchiveFeedback] = useState<{ok: boolean; code?: string} | null>(null);
  const [openFailed, setOpenFailed] = useState(false);
  const [setupState, setSetupState] = useState<SetupState>("preview");
  const [setupRefreshKey, setSetupRefreshKey] = useState(0);
  const [now, setNow] = useState(Date.now);
  const overviewReq = useRef(0), sessionsReq = useRef(0), pending = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const reloadOverview = useCallback(async (fresh = false) => {
    const id = ++overviewReq.current;
    setOverviewBusy(true); setOverviewFailed(false); setOverviewCode(null);
    const previewWork = Promise.resolve().then(() =>
      id === overviewReq.current ? preview(fresh ? {refresh: true} : {}) : null).catch(() => null);
    try {
      const m = await readOverview({});
      if (id === overviewReq.current) {
        const next = m && "status" in m ? m : null;
        setData(next); setOverviewFailed(!next);
        if (next?.service.running !== true || next.status === "unavailable") setSetupState(dismissSetupNotice);
        if (m && "code" in m) setOverviewCode(m.code);
        else if (!m) setOverviewCode("客户端调用无返回");
      }
    } catch {
      if (id === overviewReq.current) {
        setData(null); setOverviewFailed(true); setSetupState(dismissSetupNotice);
      }
    }
    finally { if (id === overviewReq.current) { setOverviewBusy(false); setNow(Date.now()); } }
    const m = await previewWork;
    if (id === overviewReq.current) setCleanable(m && "groups" in m ? m.cleanableCount : null);
  }, [readOverview, preview]);

  const reloadSessions = useCallback(async () => {
    const id = ++sessionsReq.current;
    setSessionsBusy(true); setBlockedIds(null);
    try {
      const res = await list({});
      if (id !== sessionsReq.current) return;
      setItems("items" in res ? res.items : null);
      if ("items" in res) {
        const ids = res.items.filter(i => i.state === "failed").map(i => i.id);
        if (!ids.length) setBlockedIds(new Set());
        else {
          const r = await readBlockers({ids}).catch(() => null);
          if (id === sessionsReq.current && r && "blockedIds" in r) setBlockedIds(new Set(r.blockedIds));
        }
      }
    } catch { if (id === sessionsReq.current) setItems(null); }
    finally { if (id === sessionsReq.current) setSessionsBusy(false); }
  }, [list, readBlockers]);

  useEffect(() => {
    void reloadOverview(); void reloadSessions();
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => { overviewReq.current++; sessionsReq.current++; clearInterval(timer); };
  }, [reloadOverview, reloadSessions]);

  const sessionsFailed = !sessionsBusy && items === null;
  useEffect(() => {
    let active = true;
    if (!overviewFailed || !sessionsFailed || overviewCode && overviewCode !== "客户端调用无返回") setRpcDown(false);
    else {
      void Promise.allSettled([Promise.resolve().then(() => readSettings({})), Promise.resolve().then(() => readDiagnostics({}))]).then(r => {
        if (active) setRpcDown(r.every(x => x.status === "rejected"));
      });
    }
    return () => { active = false; };
  }, [overviewFailed, overviewCode, sessionsFailed, readSettings, readDiagnostics]);

  const canArchive = (item: SessionItem) => !sessionsBusy && !!blockedIds && !blockedIds.has(item.id) &&
    items?.some(row => row.id === item.id && row.state === "failed");
  async function confirmArchive() {
    if (!mounted.current || !selected || !canArchive(selected) || pending.current) return;
    pending.current = true; setArchiving(true); setArchiveFeedback(null);
    try {
      const r = await archiveRpc({id: selected.id});
      if (!mounted.current) return;
      if ("ok" in r && r.ok) setArchiveFeedback({ok: true});
      else setArchiveFeedback({ok: false, code: ["HAS_CHILD_SESSIONS", "NOT_FAILED", "ARCHIVE_IN_PROGRESS", "SESSIONS_UNAVAILABLE", "TYPE", "PROBE_FAILED", "unknown"].includes(r.code) ? r.code : "OTHER"});
    } catch {
      if (mounted.current) setArchiveFeedback({ok: false});
    } finally {
      pending.current = false;
      if (mounted.current) { setArchiving(false); setSelected(null); await reloadSessions(); }
    }
  }

  const all = items ?? [];
  const groups: Record<Filter, SessionItem[]> = {
    all, running: all.filter(i => i.state === "running"), problems: all.filter(i => i.state !== "running"),
  };
  const counts = {all: groups.all.length, running: groups.running.length, problems: groups.problems.length};
  const visible = groups[filter];
  const rowActions: RowActions = {
    tokens, now, blockedIds, archiving, archive: setSelected, go,
    open: typeof navigation?.openAgent === "function" && !openFailed ? item => {
      if (!mounted.current || !item.agentRef) return;
      try {
        void Promise.resolve(navigation.openAgent({agentId: item.agentRef.agentId})).catch(() => {
          if (mounted.current) setOpenFailed(true);
        });
      }
      catch { setOpenFailed(true); }
    } : null,
  };
  const reloadAll = () => { void reloadOverview(true); void reloadSessions(); };
  const refreshAll = () => {
    setSetupState("preview");
    setSetupRefreshKey(value => value + 1);
    reloadAll();
  };
  const showCompatibility = () => { if (!compatibility.busy) void compatibility.load(compatibility.result ? {refresh: true} : {}); };
  const afterSetup = () => {
    if (!mounted.current) return;
    setSetupState("succeeded");
    setData(null);
    setRpcDown(false);
    reloadAll();
    if (compatibility.result || compatibility.busy) void compatibility.load({refresh: true});
  };
  const confirmation = selected ? <ConfirmDialog tokens={tokens} title={t("收起这个失败会话？")} onClose={() => { if (!pending.current) setSelected(null); }}
    confirm={{label: t("收起会话"), busy: archiving, disabled: !canArchive(selected), cancelDisabled: archiving, onConfirm: () => void confirmArchive()}}>
    <Text style={{color: tokens.colors.foreground, fontSize: tokens.font.body}}>{t("「{title}」会从列表移开，对话记录保留。", {title: titleOf(selected, t)})}</Text>
  </ConfirmDialog> : null;

  const health = rpcDown ? <ConnectionError tokens={tokens} onRetry={refreshAll}/>
    : <HealthStrip tokens={tokens} data={data} failed={overviewFailed} readCode={overviewCode} busy={overviewBusy}
      reload={refreshAll} go={go} inspectCompatibility={showCompatibility} checkingCompatibility={compatibility.busy}/>;
  const healthArea = setupState === "preview" ? <SetupGuide tokens={tokens} onInitialized={afterSetup} fallback={health}
    refreshKey={setupRefreshKey}/>
    : setupState === "succeeded" ? <View style={{gap: 10}}>
      <Notice tokens={tokens} tone="success" title={t("终端 Claude 已初始化")}/>
      {health}
    </View> : health;

  if (rpcDown) {
    return <Frame theme={theme} layout={layout}>
      {healthArea}
    </Frame>;
  }
  const sessionBody = sessionsBusy && !items
    ? <Card tokens={tokens}><LoadingState tokens={tokens} label={t("正在读取会话…")}/></Card>
    : !items ? <ErrorState tokens={tokens} title={t("读不到会话列表")} detail={t("稍后再试一次；如果一直这样，请重启 Paseo。")} onRetry={() => void reloadSessions()}/>
    : !visible.length ? <CardEmpty tokens={tokens} icon={all.length ? "ListFilter" : "MessageSquare"}
      title={t(all.length ? "这个分组里没有会话" : "还没有终端 Claude 会话")}
      detail={all.length ? undefined : t("在 Paseo 里新建一个用「终端 Claude」的会话，它就会出现在这里。")}/>
    : <SessionList items={visible} compact={compact} confirmingId={selected?.id} confirmation={confirmation} {...rowActions}/>;

  return <Frame theme={theme} layout={layout}>
    {healthArea}
    <Section title={t("兼容情况")}>
      {!compatibility.busy && !compatibility.result && healthSummary(data, overviewFailed, locale).action !== "compatibility"
        ? <Row wrap><Button tokens={tokens} label={t("查看兼容情况")} onPress={showCompatibility}/></Row> : null}
      <CompatibilityPanel tokens={tokens} request={compatibility} refresh={showCompatibility}
        recovery={<PageLink tokens={tokens} go={go} id={SCREEN_IDS.versions} page={t("版本与更新")} label={t("查看恢复选择")}/>}/>
      <DiagnosticCopy tokens={tokens} action={diagnostic}/>
    </Section>
    <Section title={t("会话")} trailing={<Button tokens={tokens} variant="ghost" label={compact ? "" : t("刷新")} accessibilityLabel={t("刷新会话")}
      icon="RefreshCw" busy={sessionsBusy} onPress={() => void reloadSessions()}/>}>
      <View style={{gap: 12}}>
        {items && all.length ? <FilterChips tokens={tokens} filter={filter}
          setFilter={next => { if (!pending.current) setSelected(null); setFilter(next); }} counts={counts}/> : null}
        {sessionBody}
        {archiveFeedback?.ok ? <Notice tokens={tokens} tone="success" title={t("失败会话已收起，对话记录已保留。")}/>
          : archiveFeedback ? <ErrorState tokens={tokens} title={t("没能收起这个会话")}
            detail={t(archiveFeedback.code === "HAS_CHILD_SESSIONS" ? "请先在 Paseo 处理这个会话的子会话。" : "会话可能已经变了，请刷新会话再看。")}
            retryLabel={t("刷新会话")} onRetry={() => void reloadSessions()}>
            <TechnicalDetails tokens={tokens} lines={[t(archiveFeedback.code ?? "客户端调用失败或无返回")]}/>
          </ErrorState> : null}
        {!sessionsBusy && items && !blockedIds && groups.problems.some(i => i.state === "failed") ?
          <Text accessibilityRole="alert" style={{color: tokens.colors.foregroundMuted, fontSize: tokens.font.small}}>
            {t("暂时不能确认能否收起，请点「刷新会话」。")}
          </Text> : null}
      </View>
    </Section>
    <Section title={t("运行环境")}>
      <Environment tokens={tokens} data={data} busy={overviewBusy} cleanable={cleanable} now={now} go={go} compact={compact}/>
    </Section>
  </Frame>;
}

export default withUiI18n(StatusScreen);
