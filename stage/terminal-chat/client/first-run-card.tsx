import * as React from "react";
import {useEffect, useRef, useState, type ReactNode} from "react";
import {Text, TextInput, View} from "react-native";
import * as nativeUi from "@getpaseo/plugin/client/ui";
import {setupInitializeRpc, setupPreviewRpc, type SetupErrorCode, type SetupPreviewData} from "../shared/setup-contract";
import {useSetupInitialize, useSetupPreview} from "./experience-client";
import {setupIssueText, useUiI18n} from "./i18n";
import {Button, Card, ErrorState, Glyph, Notice, Pill, Row, isComponent} from "./ui-kit";
import type {Tokens} from "./theme-tokens";

type GuideProps = {tokens: Tokens; onInitialized: () => void};
type Feedback = {status: "invalid" | "unavailable" | "invalidPort"} | {status: "error"; code: SetupErrorCode};
type SetupAttempt = {data: SetupPreviewData; busy: boolean};
type ManualField = "paseoInstallRoot" | "hookPort";
const useMountEffect = typeof React.useLayoutEffect === "function" ? React.useLayoutEffect : useEffect;

function manualField(code: SetupErrorCode): ManualField | undefined {
  if (code === "PASEO_ROOT_NOT_FOUND" || code === "PASEO_CLI_NOT_FOUND") return "paseoInstallRoot";
  if (code === "HOOK_PORT_UNAVAILABLE") return "hookPort";
}

export function FirstRunSetup({tokens, onInitialized, fallback, refreshKey}: GuideProps & {fallback: ReactNode; refreshKey: number}) {
  const {preview, retry} = useSetupPreview(setupPreviewRpc, refreshKey);
  const i18n = useUiI18n();
  const [initialized, setInitialized] = useState(false);
  const [attempt, setAttempt] = useState<SetupAttempt | null>(null);
  if (attempt && !attempt.busy && preview.status === "ok" && preview.data.initialized === true) setAttempt(null);
  const currentPreview = preview.status === "ok" && !preview.data.initialized ? preview.data : null;
  const data = attempt?.busy || preview.status !== "ok" ? attempt?.data : currentPreview;
  if (!initialized && data) {
    return <FirstRunCard tokens={tokens} data={data} busy={attempt?.busy ?? false} onAttempt={setAttempt}
      onInitialized={() => {
        setInitialized(true);
        setAttempt(null);
        onInitialized();
      }}/>;
  }
  const failed = preview.status === "error" || preview.status === "invalid" || preview.status === "failed";
  return <>
    {!initialized && failed ? <ErrorState tokens={tokens} title={i18n.t("暂时无法检查初始化状态")}
      detail={preview.status === "error" ? setupIssueText(preview.code, i18n) : undefined} onRetry={retry}/> : null}
    {fallback}
  </>;
}

function SetupInput({tokens, label, value, placeholder, busy, numeric, onChangeText}: {
  tokens: Tokens; label: string; value: string; placeholder?: string; busy: boolean; numeric?: boolean;
  onChangeText: (value: string) => void;
}) {
  return <View style={{gap: 4}}>
    <Text style={{color: tokens.colors.foregroundMuted, fontSize: tokens.font.body}}>{label}</Text>
    <TextInput accessibilityLabel={label} value={value} placeholder={placeholder} inputMode={numeric ? "numeric" : undefined}
      placeholderTextColor={tokens.colors.foregroundMuted} editable={!busy} autoCorrect={false} autoCapitalize="none"
      onChangeText={onChangeText} style={{color: tokens.colors.foreground, borderWidth: 1, borderColor: tokens.colors.border,
        borderRadius: tokens.radius.control, paddingHorizontal: 12, minHeight: 36}}/>
  </View>;
}

function FirstRunCard({tokens, data, busy, onAttempt, onInitialized}: GuideProps & {
  data: SetupPreviewData; busy: boolean; onAttempt: (attempt: SetupAttempt) => void;
}) {
  const i18n = useUiI18n();
  const {t} = i18n;
  const initialize = useSetupInitialize(setupInitializeRpc);
  const input = useRef<nativeUi.SettingsInputHandle | null>(null);
  const pending = useRef(false);
  const mounted = useRef(false);
  const [claudePath, setClaudePath] = useState("");
  const [paseoInstallRoot, setPaseoInstallRoot] = useState("");
  const [hookPortText, setHookPortText] = useState("");
  const [requestedInputs, setRequestedInputs] = useState<Partial<Record<ManualField, true>>>({});
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  useMountEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const showInput = (field: ManualField) => requestedInputs[field] || data.issues.some(code => manualField(code) === field);
  const showPaseoInput = showInput("paseoInstallRoot");
  const showPortInput = showInput("hookPort");
  const actionLabel = t("一键初始化");
  const heading = {color: tokens.colors.foreground, fontSize: tokens.font.title, fontWeight: "600"} as const;
  const muted = {color: tokens.colors.foregroundMuted, fontSize: tokens.font.body};
  if (!data.platformSupported) return <Card tokens={tokens} tone="warning">
    <Row><Glyph name="Info" color={tokens.tones.warning.foreground}/><Text style={heading}>{t("仅支持 Windows")}</Text></Row>
    <Text style={muted}>{setupIssueText("UNSUPPORTED_PLATFORM", i18n)}</Text>
    <Row><Button tokens={tokens} label={actionLabel} disabled onPress={() => undefined}/></Row>
  </Card>;

  function changePath(path: string) {
    if (!mounted.current) return;
    setClaudePath(path);
    setFeedback(null);
  }

  async function runSetup() {
    if (!mounted.current || pending.current) return;
    const port = showPortInput ? hookPortText.trim() : "";
    const hookPort = Number(port);
    if (port && (!/^\d+$/.test(port) || hookPort < 1024 || hookPort > 65535)) {
      setFeedback({status: "invalidPort"});
      return;
    }
    const path = claudePath.trim();
    const root = showPaseoInput ? paseoInstallRoot.trim() : "";
    pending.current = true;
    onAttempt({data, busy: true});
    setFeedback(null);
    const result = await initialize({
      ...(path ? {claudePath: path} : {}),
      ...(root ? {paseoInstallRoot: root} : {}),
      ...(port ? {hookPort} : {}),
    });
    if (!mounted.current) return;
    if (result.status === "ok") {
      onInitialized();
    } else {
      pending.current = false;
      const field = result.status === "error" ? manualField(result.code) : undefined;
      if (field) setRequestedInputs(current => ({...current, [field]: true}));
      setFeedback(result);
      onAttempt({data, busy: false});
    }
  }

  const pathText = (path: string | null): string => path ?? t("未检测到");
  const pathLabel = t("Claude Code 路径");
  const placeholder = t(data.detectedClaudePath ? "留空使用自动探测到的路径" : "填写 claude.exe 的完整路径");
  const SettingsInput = nativeUi.SettingsInput;
  const previewRows: ReadonlyArray<readonly [string, string]> = [
    [t("检测到的 Claude Code"), [pathText(data.detectedClaudePath), data.detectedClaudeVersion].filter(Boolean).join(" · ")],
    [t("检测到的 Paseo 安装目录"), pathText(data.detectedPaseoRoot)],
    [t("数据目录"), pathText(data.dataDir)],
    [t("本地监听端口"), String(data.suggestedHookPort)],
  ];
  const errorMessage = feedback?.status === "error" ? setupIssueText(feedback.code, i18n)
    : feedback?.status === "invalidPort" ? t("请输入 1024 到 65535 之间的整数。")
    : feedback?.status === "invalid" ? t("初始化请求或返回结果无效。请检查路径后重试。")
    : feedback?.status === "unavailable" ? t("初始化暂时不可用。请稍后重试。") : null;
  const issues = [...new Set(data.issues)].filter(code => code !== "ALREADY_INITIALIZED" &&
    (claudePath.trim() === "" || (code !== "CLAUDE_NOT_FOUND" && code !== "CLAUDE_PATH_INVALID")));

  return <Card tokens={tokens}>
    <Row gap={10}>
      <View style={{backgroundColor: tokens.tones.info.background, borderRadius: tokens.radius.control, padding: 8}}>
        <Glyph name="Terminal" size={18} color={tokens.tones.info.foreground}/>
      </View>
      <Text style={heading}>{t("首次启用终端 Claude")}</Text>
    </Row>
    <Text style={muted}>{t("初始化仅在下方数据目录创建本地受管状态，不会修改 ~/.claude/settings.json。")}</Text>
    <View style={{gap: 8, padding: 12, borderWidth: 1, borderColor: tokens.colors.border, borderRadius: tokens.radius.control}}>
      {previewRows.map(([label, value]) => <Row key={label} wrap gap={10}>
        <Text style={{...muted, minWidth: 152}}>{label}</Text>
        <Text selectable style={{color: tokens.colors.foreground, flexShrink: 1, fontSize: tokens.font.small}}>{value}</Text>
      </Row>)}
    </View>
    {isComponent(SettingsInput) ? <SettingsInput label={pathLabel} initialValue={claudePath} placeholder={placeholder} disabled={busy}
      onChangeText={changePath} ref={input}/> : <SetupInput tokens={tokens} label={pathLabel} value={claudePath}
      placeholder={placeholder} busy={busy} onChangeText={changePath}/>}
    {data.claudeCandidates.length ? <View style={{gap: 6}}>
      <Text style={muted}>{t("候选路径")}</Text>
      <Row wrap>{data.claudeCandidates.map((path, index) => <Button tokens={tokens} key={index}
        label={path} wrapLabel disabled={busy}
        onPress={() => { changePath(path); input.current?.replaceText(path); }}/>)}</Row>
    </View> : null}
    {showPaseoInput ? <SetupInput tokens={tokens} label={t("Paseo 安装目录")} value={paseoInstallRoot}
      placeholder={t("填写 Paseo 安装目录的完整路径")} busy={busy}
      onChangeText={value => { setPaseoInstallRoot(value); setFeedback(null); }}/> : null}
    {showPortInput ? <SetupInput tokens={tokens} label={t("本地监听端口")} value={hookPortText} numeric busy={busy}
      onChangeText={value => { setHookPortText(value); setFeedback(null); }}/> : null}
    {issues.map(code => {
      const message = setupIssueText(code, i18n);
      return message === errorMessage ? null : <Text key={code} style={{color: tokens.tones.warning.foreground}}>{message}</Text>;
    })}
    {errorMessage ? <Notice tokens={tokens} tone="danger" title={errorMessage}/> : null}
    <Row wrap>
      <Button tokens={tokens} label={actionLabel} variant="primary" busy={busy} onPress={() => { void runSetup(); }}/>
      {busy ? <Pill tokens={tokens} tone="info" label={t("正在初始化…")}/> : null}
    </Row>
  </Card>;
}
