import {useCallback, useEffect, useRef, useState} from "react";
import {Pressable, Text, TextInput, View} from "react-native";
import {useRpc} from "@getpaseo/plugin/client";
import * as clientUi from "@getpaseo/plugin/client/ui";
import type {SettingsInputHandle} from "@getpaseo/plugin/client/ui";
import {z} from "zod";
import {candidateVersionRpc} from "../shared/admin-contract";
import {
  EMPTY_RUNTIME_SETTINGS, RUNTIME_DIAGNOSTIC_SEVERITY, RUNTIME_SETTING_LABELS,
  RUNTIME_STATIC_SETTING_FIELDS, candidateStatusMessage,
  resetRuntimeSettings, runtimeCandidatesRpc, runtimeDiagnosticsRpc, runtimeSettingsRpc,
  safeParseRuntimeSettings, saveRuntimeSettings,
  type ProbeCandidate, type RuntimeCandidatesStatus, type RuntimeDiagnostics,
  type RuntimeDiagnosticCode, type RuntimeSettingField, type RuntimeSettingsInput, type SettingsFormIssue, type SettingsSaveOutcome,
} from "../shared/settings-contract";
import {SetupGuide, useUiI18n, withUiI18n, type UiI18n} from "./experience-client";
import type {Tokens} from "./theme-tokens";
import {
  Button, Card, Disclosure, ErrorState, Frame, LoadingState, NativeCard, Notice, Pill, Row, Section, TechnicalDetails,
  isComponent, useOptionalToast, useTokens, type ScreenProps,
} from "./ui-kit";

const {SettingsInput, SettingsSwitch} = clientUi;
type NoticeState = {kind: "success" | "error" | "info"; messages: readonly string[]};
type TextField = "claudePath" | "claudeMinVersion" | "paseoInstallRoot" | "hookPort";
type InputHandle = Pick<SettingsInputHandle, "focus"> & Partial<Pick<SettingsInputHandle, "replaceText">>;
type SettingsForm = {draft: RuntimeSettingsInput; saved: RuntimeSettingsInput};
const ADVANCED: readonly RuntimeSettingField[] = ["claudeMinVersion", "paseoInstallRoot", "hookPort"];
const LABELS = {...RUNTIME_SETTING_LABELS, hookPort: "连接端口"};
const jsonValue = z.json();
const DIAGNOSTIC_TEXT: Record<RuntimeDiagnosticCode, string> = {
  "settings.storage.invalid": "保存的设置已损坏，请恢复默认后重新填写。",
  "settings.read.failed": "暂时读不到保存的设置，请点「刷新」。",
  "settings.ports.empty": "请填 1 到 65535 之间的端口号，或留空。",
  "settings.path.missing": "这个位置找不到文件，请核对位置后重新保存。",
  "settings.active.unknown": "暂时确认不了哪些设置已生效，请点「刷新」。",
  "settings.unapplied": "部署选项已保存，需重新部署。",
  "settings.diagnostics.failed": "暂时读不到设置状态，请点「刷新」。",
  "settings.probe.failed": "自动查找失败，请手动填写。",
};
const FIELD_META: Record<TextField, {hint: string; placeholder: string}> = {
  claudePath: {hint: "留空就自动查找", placeholder: "自动查找"},
  claudeMinVersion: {hint: "低于这个版本的 Claude 不会被使用", placeholder: "不限"},
  paseoInstallRoot: {hint: "一般能自动找到，不用填", placeholder: "自动"},
  hookPort: {hint: "一般留空，由系统自动分配", placeholder: "自动"},
};
const same = (l: RuntimeSettingsInput, r: RuntimeSettingsInput) =>
  (Object.keys(EMPTY_RUNTIME_SETTINGS) as Array<keyof RuntimeSettingsInput>).every(k => (l[k] ?? null) === (r[k] ?? null));
const formatNotice = (messages: readonly string[], {t, locale}: UiI18n) =>
  messages.map(message => t(message)).join(locale === "en" ? " " : "");

function FallbackSwitch({tokens, label, hint, value, onValueChange, disabled}: {
  tokens: Tokens; label: string; hint: string; value: boolean; onValueChange: (v: boolean) => void; disabled?: boolean;
}) {
  const {colors} = tokens;
  return <Pressable accessibilityRole="switch" accessibilityLabel={label}
    accessibilityState={{checked: value, disabled}} disabled={disabled}
    onPress={() => onValueChange(!value)} style={{flexDirection: "row", alignItems: "center", gap: 12, padding: 16}}>
    <View style={{flex: 1, gap: 2}}>
      <Text style={{color: colors.foreground, fontSize: tokens.font.body}}>{label}</Text>
      <Text style={{color: colors.foregroundMuted, fontSize: tokens.font.small}}>{hint}</Text>
    </View>
    <View style={{width: 36, height: 20, borderRadius: 10, padding: 2,
      backgroundColor: value ? colors.accent : colors.surface2, alignItems: value ? "flex-end" : "flex-start"}}>
      <View style={{width: 16, height: 16, borderRadius: 8, backgroundColor: value ? colors.accentForeground : colors.foregroundMuted}}/>
    </View>
  </Pressable>;
}

function CandidatePills({tokens, items, onPick}: {tokens: Tokens; items: ProbeCandidate[]; onPick: (v: string) => void}) {
  const {colors} = tokens;
  const {t} = useUiI18n();
  return <>{items.map(item =>
    <Pressable key={item.value} accessibilityRole="button" accessibilityLabel={t("使用 {path}", {path: item.value})}
      onPress={() => onPick(item.value)} style={{paddingHorizontal: 10, paddingVertical: 4, borderRadius: tokens.radius.pill,
        borderWidth: 1, borderColor: colors.border, maxWidth: "100%"}}>
      <Text style={{color: colors.foregroundMuted, fontSize: tokens.font.tiny}}>{item.value}</Text>
    </Pressable>
  )}</>;
}

function SettingsScreen({theme, layout}: ScreenProps) {
  const tokens = useTokens(theme), {colors} = tokens, toast = useOptionalToast();
  const i18n = useUiI18n();
  const {t, locale} = i18n;
  const currentI18n = useRef(i18n);
  currentI18n.current = i18n;
  const read = useRpc(runtimeSettingsRpc.read), write = useRpc(runtimeSettingsRpc.write), reset = useRpc(runtimeSettingsRpc.reset);
  const loadDiagnostics = useRpc(runtimeDiagnosticsRpc), readCandidateVersion = useRpc(candidateVersionRpc);
  const loadCandidates = useRpc(runtimeCandidatesRpc);
  const [form, setForm] = useState<SettingsForm>({draft: EMPTY_RUNTIME_SETTINGS, saved: EMPTY_RUNTIME_SETTINGS});
  const {draft, saved} = form;
  const latestForm = useRef(form);
  const [revision, setRevision] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [corrupt, setCorrupt] = useState(false);
  const [diagnostics, setDiagnostics] = useState<RuntimeDiagnostics | null>(null);
  const [diagnosticsFailed, setDiagnosticsFailed] = useState(false);
  const [candidates, setCandidates] = useState<ProbeCandidate[]>([]);
  const [candidateStatus, setCandidateStatus] = useState<RuntimeCandidatesStatus | null>(null);
  const [issues, setIssues] = useState<SettingsFormIssue[]>([]);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [stale, setStale] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [finding, setFinding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [probe, setProbe] = useState<{path: string; version: string | null} | null>(null);
  const [focusField, setFocusField] = useState<TextField | null>(null);
  const [initialized, setInitialized] = useState(false);
  const [setupRefreshKey, setSetupRefreshKey] = useState(0);
  const inputs = useRef<Partial<Record<TextField, InputHandle>>>({});
  const mounted = useRef(false);
  const mutating = useRef(false);
  const settingsRequest = useRef(0);
  const diagnosticsRequest = useRef(0);

  useEffect(() => {
    if (!focusField || busy) return;
    inputs.current[focusField]?.focus();
    setFocusField(null);
  }, [focusField, busy]);

  const selected = candidates.find(i => i.field === "claudePath" && i.exists && i.value === draft.claudePath)?.value;
  useEffect(() => {
    let active = true; setProbe(null);
    if (selected) void readCandidateVersion({selected}).then(
      r => { if (active) setProbe({path: selected, version: "version" in r ? r.version : null}); },
      () => { if (active) setProbe({path: selected, version: null}); },
    );
    return () => { active = false; };
  }, [selected, readCandidateVersion]);

  const refreshDiagnostics = useCallback(async () => {
    if (!mounted.current) return;
    const request = ++diagnosticsRequest.current;
    const [diag, cand] = await Promise.allSettled([
      Promise.resolve().then(() => loadDiagnostics({})),
      Promise.resolve().then(() => loadCandidates({})),
    ]);
    if (request !== diagnosticsRequest.current) return;
    setDiagnostics(diag.status === "fulfilled" ? diag.value : null);
    setDiagnosticsFailed(diag.status === "rejected");
    setCandidates(cand.status === "fulfilled" ? cand.value.candidates : []);
    setCandidateStatus(cand.status === "fulfilled" ? cand.value.status : "probe_failed");
  }, [loadDiagnostics, loadCandidates]);

  const updateForm = useCallback((next: SettingsForm) => {
    latestForm.current = next;
    setForm(next);
  }, []);

  const adopt = useCallback((values: RuntimeSettingsInput, nextRevision: string) => {
    updateForm({draft: values, saved: values}); setRevision(nextRevision); setGeneration(v => v + 1);
  }, [updateForm]);

  const reload = useCallback(async (preserveDraft = false) => {
    if (!mounted.current) return;
    const request = ++settingsRequest.current;
    const formAtRequest = latestForm.current;
    const isCurrent = () => request === settingsRequest.current &&
      (!preserveDraft || (!mutating.current && latestForm.current === formAtRequest));
    if (!preserveDraft) setBusy(true);
    const diagWork = refreshDiagnostics();
    try {
      const res = await read({});
      if (!isCurrent()) return;
      const parsed = res.status === "ready" ? safeParseRuntimeSettings(res.values) : null;
      if (parsed?.ok) {
        adopt(parsed.values, res.revision); setIssues([]); setCorrupt(false);
      } else {
        setRevision(res.revision); setCorrupt(true);
        setIssues(parsed?.issues ?? []);
      }
      setNotice(null); setStale(false); setLoadFailed(false); setLoaded(true);
    } catch {
      if (isCurrent()) setLoadFailed(true);
    } finally {
      await diagWork;
      if (request === settingsRequest.current && !mutating.current) setBusy(false);
    }
  }, [read, refreshDiagnostics, adopt]);

  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
      settingsRequest.current++;
      diagnosticsRequest.current++;
    };
  }, [reload]);

  const refresh = () => {
    setInitialized(false);
    setSetupRefreshKey(value => value + 1);
    void reload();
  };

  const setup = initialized
    ? <Notice tokens={tokens} tone="success" title={t("终端 Claude 已初始化")}/>
    : <SetupGuide tokens={tokens} refreshKey={setupRefreshKey} onInitialized={() => {
      if (!mounted.current) return;
      setInitialized(true);
      const {draft, saved} = latestForm.current;
      if (mutating.current || !same(draft, saved)) void refreshDiagnostics();
      else void reload(true);
    }}/>;

  const updateField = (field: RuntimeSettingField, value: string | number | boolean | null) => {
    const {draft, saved} = latestForm.current;
    updateForm({draft: {...draft, [field]: value}, saved});
    setIssues(cur => cur.filter(i => i.field !== field));
    if (!stale) setNotice(null);
  };
  const fieldError = (field: RuntimeSettingField) => {
    const issue = issues.find(i => i.field === field);
    if (!issue) return null;
    if (field === "claudePath") return t("请填写完整的程序位置，或点「自动查找 Claude」。");
    if (field === "paseoInstallRoot") return t("请填写完整的 Paseo 安装位置，或留空。");
    return t(issue.message);
  };

  async function finish(outcome: SettingsSaveOutcome, messages: readonly string[] = [outcome.message]) {
    if (!mounted.current) return;
    if (outcome.kind === "saved") {
      adopt(outcome.values, outcome.revision); setIssues([]); setStale(false); setCorrupt(false);
      setNotice({kind: "success", messages});
      try { toast?.show(formatNotice(messages, currentI18n.current), {variant: "success"}); } catch {}
      await refreshDiagnostics();
    } else if (outcome.kind === "conflict") {
      setStale(true); setNotice({kind: "error", messages: ["设置已在别处改过。"]});
    } else {
      setIssues(outcome.issues);
      if (outcome.issues.some(i => ADVANCED.includes(i.field as RuntimeSettingField))) setAdvanced(true);
      const field = outcome.issues[0]?.field;
      if (field && Object.hasOwn(FIELD_META, field)) setFocusField(field as TextField);
      setNotice({kind: "error", messages: [outcome.issues.length ? "请修改标出的问题，再保存设置。" : outcome.message]});
    }
  }

  async function runMutation(work: (rev: string) => Promise<void>) {
    if (!mounted.current || revision === null || stale || loadFailed || mutating.current) return;
    mutating.current = true; setBusy(true);
    try { await work(revision); } finally {
      mutating.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  const handleSave = () => runMutation(async rev => {
    if (corrupt) return;
    const outcome = await saveRuntimeSettings({write: input => write({...input, values: jsonValue.parse(input.values)})}, draft, rev);
    if (outcome.kind !== "saved") { await finish(outcome); return; }
    const deploymentChanged = RUNTIME_STATIC_SETTING_FIELDS.some(k => outcome.values[k] !== (saved[k] ?? null));
    const idleChanged = (outcome.values.idleCloseTerminal === true) !== (saved.idleCloseTerminal === true);
    const messages: string[] = [];
    if (idleChanged) messages.push("空闲关闭设置已更新。");
    if (deploymentChanged) messages.push("部署选项已保存，需重新部署。");
    await finish(outcome, messages.length ? messages : ["设置已保存。"]);
  });
  const handleReset = () => runMutation(async rev => finish(await resetRuntimeSettings({reset}, rev),
    ["已清除自定义设置，空闲关闭恢复为关闭。运行中的部署选项仍沿用原值。"]));

  const pick = (field: "claudePath" | "paseoInstallRoot", value: string) => {
    inputs.current[field]?.replaceText?.(value);
    updateField(field, value);
  };

  async function findClaude() {
    if (!mounted.current) return;
    setFinding(true);
    try {
      const res = await loadCandidates({});
      if (!mounted.current) return;
      setCandidates(res.candidates); setCandidateStatus(res.status);
      const hit = res.candidates.find(i => i.field === "claudePath" && i.exists);
      if (hit) pick("claudePath", hit.value);
      else setNotice({kind: "info", messages: [candidateStatusMessage(res.status) ?? "没有找到 Claude，请手动填写。"]});
    } catch {
      if (mounted.current) setNotice({kind: "error", messages: ["自动查找失败，请重试。"]});
    } finally {
      if (mounted.current) setFinding(false);
    }
  }

  function input(field: TextField) {
    const value = draft[field], meta = FIELD_META[field];
    const props = {
      label: t(LABELS[field]), hint: t(meta.hint), error: fieldError(field),
      initialValue: value == null ? "" : String(value), placeholder: t(meta.placeholder), disabled: busy || corrupt || loadFailed,
      onChangeText: (text: string) => updateField(
        field, text.trim() === "" ? null : field === "hookPort" && /^\d+$/.test(text.trim()) ? Number(text.trim()) : text,
      ),
    };
    if (isComponent(SettingsInput)) return <SettingsInput key={field + ":" + generation}
      ref={(handle: SettingsInputHandle | null) => { inputs.current[field] = handle ?? undefined; }} {...props}/>;
    return <View key={field} style={{padding: 16, gap: 4}}>
      <Text style={{color: colors.foreground, fontSize: tokens.font.body}}>{props.label}</Text>
      {TextInput ? <TextInput accessibilityLabel={props.label} value={props.initialValue} placeholder={props.placeholder}
        ref={(handle: TextInput | null) => { inputs.current[field] = handle ?? undefined; }}
        placeholderTextColor={colors.foregroundMuted} editable={!props.disabled} autoCorrect={false} autoCapitalize="none"
        onChangeText={props.onChangeText} style={{color: colors.foreground, borderWidth: 1,
          borderColor: props.error ? tokens.tones.danger.foreground : colors.border,
          borderRadius: tokens.radius.control, paddingHorizontal: 12, minHeight: 36}}/> : null}
      <Text style={{color: colors.foregroundMuted, fontSize: tokens.font.small}}>{props.hint}</Text>
      {props.error ? <Text accessibilityLiveRegion="polite"
        style={{color: tokens.tones.danger.foreground, fontSize: tokens.font.small}}>{props.error}</Text> : null}
    </View>;
  }

  function toggle(field: "hiddenTerminal" | "idleCloseTerminal", hint: string, value: boolean) {
    const label = t(LABELS[field]), onValueChange = (next: boolean) => updateField(field, next);
    return isComponent(SettingsSwitch)
      ? <SettingsSwitch key={field} label={label} hint={t(hint)} value={value}
          disabled={busy || corrupt || loadFailed} error={fieldError(field)} onValueChange={onValueChange}/>
      : <FallbackSwitch key={field} tokens={tokens} label={label} hint={t(hint)}
          value={value} disabled={busy || corrupt || loadFailed} onValueChange={onValueChange}/>;
  }

  const dirty = !same(draft, saved), active = diagnostics?.active;
  const hidden = (draft.hiddenTerminal ?? active?.hiddenTerminal ?? true) !== false;
  const otherCandidates = candidates.filter(i => i.field === "claudePath" && i.value !== draft.claudePath);
  const installCandidates = candidates.filter(i => i.field === "paseoInstallRoot" && i.value !== draft.paseoInstallRoot);
  const problems = (diagnostics?.diagnostics ?? []).filter(i => !["settings.unapplied", "settings.storage.invalid", "settings.read.failed"].includes(i.code));
  const changed = active?.status === "unapplied" ? active.changedFields.filter(f => f !== "idleCloseTerminal") : [];
  const status = dirty ? <Pill tokens={tokens} tone="info" label={t("有未保存的修改")}/>
    : active?.status === "applied" ? <Pill tokens={tokens} tone="success" label={t("部署选项已生效")}/>
    : active?.status === "unapplied" ? <Pill tokens={tokens} tone="warning" label={t("部署选项需重新部署")}/> : null;
  const probeFailedNotice = candidateStatus === "probe_failed"
    ? <Text style={{color: tokens.tones.danger.foreground, fontSize: tokens.font.small}}>{t("自动查找失败，请手动填写。")}</Text> : null;
  const problemNotices = problems.length || diagnosticsFailed ? <View style={{gap: 8}}>
    {diagnosticsFailed ? <Notice tokens={tokens} tone="warning" title={t("暂时读不到设置状态，请稍后点「刷新」。")}/> : null}
    {problems.map(item => <Notice key={item.code + (item.field ?? "")} tokens={tokens}
      tone={RUNTIME_DIAGNOSTIC_SEVERITY[item.code] === "error" ? "danger" : "warning"}
      title={(item.field && item.field !== "settings" ? t(LABELS[item.field]) + " · " : "") + t(DIAGNOSTIC_TEXT[item.code])}>
      <TechnicalDetails tokens={tokens} lines={[item.code, ...(item.field ? [item.field] : [])]}/>
    </Notice>)}
  </View> : null;

  const loadingSettings = loadFailed ? <>
    <ErrorState tokens={tokens} title={t("暂时读不到设置")} onRetry={refresh} retryLabel={t("刷新")}>
      <TechnicalDetails tokens={tokens} lines={["settings.read.failed"]}/>
    </ErrorState>
    {status ? <View style={{flexDirection: "row"}}>{status}</View> : null}
    {problemNotices}{probeFailedNotice}
  </> : <LoadingState tokens={tokens} label={t("正在读取设置…")}/>;

  const settings = loaded ? <>
    {loadFailed ? <ErrorState tokens={tokens} title={t("暂时读不到设置")} detail={t("下面显示的是上次读到的设置。")} onRetry={refresh} retryLabel={t("刷新")}/> : null}
    {corrupt && !loadFailed ? <Notice tokens={tokens} tone="danger" title={t("保存的设置已损坏")} detail={t("请恢复默认后重新填写。")}>
      <TechnicalDetails tokens={tokens} lines={["settings.storage.invalid", ...issues.map(issue => issue.field)]}/>
    </Notice> : null}
    {notice ? <Notice tokens={tokens} tone={notice.kind === "error" ? "danger" : notice.kind} title={formatNotice(notice.messages, i18n)}>
      {stale ? <View style={{flexDirection: "row"}}>
        <Button tokens={tokens} label={t("刷新后再改")} icon="RefreshCw" onPress={refresh}/>
      </View> : null}
    </Notice> : null}
    <Section title={t("保存后生效")} trailing={status}>
      <NativeCard tokens={tokens}>
        {toggle("idleCloseTerminal", "默认关闭。开启后，下次检查空闲时会使用新设置。", draft.idleCloseTerminal === true)}
      </NativeCard>
    </Section>
    <Section title={t("保存后需重新部署")}>
      <NativeCard tokens={tokens}>
        {toggle("hiddenTerminal", "关闭此项并重新部署后，可在工作区看到 Claude 终端窗口。", hidden)}
        {input("claudePath")}
        <Row wrap style={{paddingHorizontal: 16, paddingBottom: 14, paddingTop: 2}}>
          <Button tokens={tokens} label={t("自动查找 Claude")} icon="Search" busy={finding} disabled={busy || corrupt || loadFailed} onPress={() => void findClaude()}/>
          {selected && probe?.path === selected ? <Pill tokens={tokens} tone={probe.version ? "success" : "danger"}
            label={t(probe.version ? "已找到 Claude" : "找到 Claude，暂时读不到版本")}/> : null}
          {probeFailedNotice}
          <CandidatePills tokens={tokens} items={otherCandidates} onPick={v => pick("claudePath", v)}/>
        </Row>
        {selected && probe?.path === selected ? <TechnicalDetails tokens={tokens} lines={[probe.version ?? "VERSION_UNAVAILABLE"]}/> : null}
      </NativeCard>
    <Card tokens={tokens} padded={false}>
      <View style={{paddingHorizontal: 16, paddingVertical: 12}}>
        <Disclosure tokens={tokens} title={t("部署选项")} open={advanced} onToggle={() => setAdvanced(!advanced)}
          trailing={<Text style={{color: colors.foregroundMuted, fontSize: tokens.font.small}}>{t("一般不用改")}</Text>}/>
      </View>
      {advanced ? <View style={{borderTopWidth: 1, borderColor: colors.border}}>
        {input("claudeMinVersion")}
        {input("paseoInstallRoot")}
        {installCandidates.length ? <Row wrap style={{paddingHorizontal: 16, paddingBottom: 12}}>
          <CandidatePills tokens={tokens} items={installCandidates} onPick={v => pick("paseoInstallRoot", v)}/>
        </Row> : null}
        {input("hookPort")}
      </View> : null}
    </Card>
    </Section>
    {problemNotices}
    {changed.length && !dirty ? <Notice tokens={tokens} tone="warning" title={t("部署选项已保存，需重新部署。")}
      detail={changed.map(field => t(LABELS[field])).join(locale === "en" ? ", " : "、")}>
      <TechnicalDetails tokens={tokens} lines={["settings.unapplied", ...changed]}/>
    </Notice> : null}
    <Row wrap>
      <Button tokens={tokens} variant="primary" label={t("保存")} icon="Check" busy={busy && !finding}
        disabled={stale || revision === null || !dirty || corrupt || loadFailed} onPress={() => void handleSave()}/>
      <Button tokens={tokens} label={t("恢复默认")} icon="RotateCcw"
        disabled={busy || stale || revision === null || loadFailed} onPress={() => void handleReset()}/>
      <Button tokens={tokens} variant="ghost" label={t("刷新")} icon="RefreshCw" disabled={busy} onPress={refresh}/>
      <View style={{flex: 1}}/>
      <Text style={{color: colors.foregroundMuted, fontSize: tokens.font.tiny}}>{dirty ? t("改完记得保存") : ""}</Text>
    </Row>
  </> : loadingSettings;

  return <Frame theme={theme} layout={layout}>
    {setup}
    {settings}
  </Frame>;
}

export default withUiI18n(SettingsScreen);
