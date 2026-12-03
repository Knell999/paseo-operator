import type { ActionKind, ActionStatus, BatchView, OperatorEvent, PauseReason } from "../shared/events";

export const strings = {
  screenTitle: "오퍼레이터 관제",
  sidebarTitle: "오퍼레이터",
  openScreen: "오퍼레이터 관제 열기",
  briefNowCommand: "지금 브리핑 요청",
  settingsTitle: "오퍼레이터",

  phase: {
    none: "없음",
    creating: "만드는 중",
    idle: "대기",
    reporting: "보고 중",
    paused: "일시 중지",
    recovering: "복구 대기",
  },
  operatorLabel: "오퍼레이터",
  lastDispatch: "마지막 발송",
  neverDispatched: "아직 없음",
  pendingReports: (n: number) => `보고 대기 이벤트 ${n}건`,
  awaitingReattach: "전용 도구를 다시 붙이는 중입니다. 붙은 것을 확인한 뒤 발송을 재개합니다.",
  recoveryWaitingDetail:
    "플러그인이 다시 시작된 뒤 앱 연결이나 새 이벤트를 기다리고 있습니다. 이 화면이 열려 있으면 곧 재개됩니다.",
  retiredNote: (note: string) => `이전 오퍼레이터: ${note}`,

  startOperator: "오퍼레이터 시작",
  retryCreate: "생성 다시 시도",
  createFailed: (message: string) => `생성이 끝나지 않았습니다: ${message}`,
  resetState: "새 기록으로 시작",
  resetStateHint: "손상된 기록은 사본으로 남겨 두었습니다(없어진 경우에는 사본이 없습니다). 누르면 새 기록으로 시작하며, 이전 오퍼레이터가 있었다면 직접 보관해야 합니다. 그 전의 피드 이벤트는 보고 상태 불명으로 남고 다시 보고하지 않습니다.",
  stateReadOnlyHint: "기록 파일을 보존하거나 새로 쓰지 못해 아무것도 저장하지 않고 멈춰 있습니다. 파일 권한을 확인한 뒤 플러그인을 다시 시작해 주세요.",
  problem: (message: string) => `플러그인 문제: ${message}`,
  feedLoss: (count: number, from: string | null, to: string | null, unreadableLines: number) =>
    `${[
      count > 0 ? `피드에 기록하지 못한 이벤트 ${count}건` : null,
      unreadableLines > 0 ? `피드 파일에서 읽을 수 없어 지운 줄 ${unreadableLines}줄` : null,
    ]
      .filter(Boolean)
      .join(", ")}이 있습니다${from ? ` (${from.slice(0, 16).replace("T", " ")}–${(to ?? from).slice(0, 16).replace("T", " ")} UTC)` : ""}. 이 기간의 보고는 빠졌을 수 있습니다.`,
  acknowledgeFeedLoss: "확인",
  openChat: "채팅 열기",
  briefNow: "지금 브리핑",
  acknowledgeEnvironment: "격리 재확인",
  acknowledgeHint: "누르기 전에 OVERVIEW.md의 격리 점검 절차를 따라 주세요. 재확인은 환경 지문만 새로 저장합니다.",
  optionsMismatchHint: "옵션 불일치는 재확인으로 풀리지 않습니다. 오퍼레이터를 보관하고 새로 시작해 주세요.",

  sectionActions: "승인 대기 동작",
  sectionAttention: "주의 필요 에이전트",
  sectionBatches: "발송 묶음 이력",
  sectionUnresolved: "미해결 묶음",
  sectionFeed: "이벤트 피드",
  emptyActions: "승인 대기 중인 동작이 없습니다.",
  emptyAttention: "막히거나 오류가 난 에이전트가 없습니다.",
  emptyBatches: "발송한 묶음이 없습니다.",
  emptyFeed: "아직 이벤트가 없습니다.",
  acknowledgeBatches: "확인",
  droppedUnresolved: (count: number, from: number | null, to: number | null) =>
    // Batches with nothing new cover no seq; only the others give a range.
    `확인하지 못한 미해결 묶음 ${count}건${from !== null && to !== null ? `(seq ${from}–${to})` : ""}`,

  execute: "실행",
  reject: "거부",
  executing: "실행 중…",

  actionKind: {
    send_prompt: "프롬프트 전송",
    create_agent: "에이전트 생성",
    permission_response: "권한 응답",
    archive_agent: "보관",
  } satisfies Record<ActionKind, string>,
  actionStatus: {
    pending: "승인 대기 중",
    executing: "실행 중",
    executed: "실행됨",
    failed: "실패",
    unknown: "결과 불명",
    rejected: "거부됨",
    expired: "만료됨",
  } satisfies Record<ActionStatus, string>,
  behavior: { queue: "현재 턴 뒤에", steer: "현재 턴에 합류", interrupt: "현재 턴을 중단하고" },
  decision: { allow: "허용", deny: "거부" },
  linkLinked: "지시가 포함된 턴의 종료를 확인했습니다",
  linkUnconfirmed: "지시 결과 연결 미확인",
  expiresAt: "만료",
  target: "대상",
  workspace: "워크스페이스",
  provider: "프로바이더/모델",
  title: "제목",
  prompt: "프롬프트",
  tool: "도구",
  requestTitle: "요청",
  requestDescription: "설명",
  command: "명령",
  delivery: "전달 방식",
  cardStale: "관제 화면과 연결되지 않아 카드에 저장된 상태를 보여 줍니다.",

  batchKind: { digest: "묶음", periodic: "정기", manual: "요청" } satisfies Record<BatchView["kind"], string>,
  batchLabel(batch: Pick<BatchView, "state" | "turn">): string {
    if (batch.state === "rejected") return "발송 거절";
    if (batch.state === "unknown" || batch.state === "conflict") return "보고 불명";
    if (batch.turn === "completed") return "보고 턴 종료";
    if (batch.turn === "failed" || batch.turn === "canceled") return "보고 턴 실패";
    return "접수됨, 보고 생성 미확인";
  },
  batchRange: (from: number | null, to: number | null, count: number) =>
    // The count leads: seqs skip numbers across restarts, so the range is not a count.
    count > 0 && from !== null && to !== null ? `이벤트 ${count}건 (순번 ${from}–${to} 사이)` : "새 이벤트 없음",

  eventKind: {
    turn_completed: "턴 종료",
    turn_failed: "오류",
    turn_canceled: "취소",
    permission_requested: "권한·질문 대기",
    permission_resolved: "해소",
    agent_created: "생성",
    agent_archived: "보관",
    omitted: "보고 생략",
  } satisfies Record<OperatorEvent["kind"], string>,
  directiveTurn: "지시가 포함된 턴",
  omittedDetail: (count: number, from: number, to: number) => `미보고 이벤트 ${count}건(seq ${from}–${to})을 보고하지 않고 버렸습니다`,
  reportState: {
    sending: "발송 중",
    pending: "보고 대기",
    closed: "발송 처리 종료",
    unknownBeforeLoss: "기록 소실 전, 보고 상태 불명",
    none: "",
  },

  attention: { permission: "권한 대기", error: "오류" },

  pauseCode: {
    fingerprint_unacknowledged: "격리 미확인",
    fingerprint_mismatch: "지문 불일치",
    fingerprint_unreadable: "지문 읽기 실패",
    catalog_changed: "플러그인 변경",
    options_mismatch: "옵션 불일치",
    state_corrupt: "기록 손상·소실",
  } satisfies Record<PauseReason["code"], string>,

  settings: {
    sectionDispatch: "보고",
    enabled: "자동 보고",
    enabledHint: "끄면 피드만 기록하고 다이제스트를 보내지 않습니다.",
    urgentImmediate: "긴급 보고 즉시",
    urgentHint: "막힘·오류를 20초 뒤에 보고합니다. 끄면 묶음 간격을 따릅니다.",
    batchMinutes: "묶음 간격(분)",
    periodicMinutes: "정기 브리핑 간격(분)",
    sectionOperator: "오퍼레이터",
    model: "모델",
    modelHint: "다음에 오퍼레이터를 시작할 때 적용됩니다.",
    save: "저장",
    saveDraft: "간격과 모델 저장",
    saved: "저장했습니다",
    invalidNumber: "숫자를 확인해 주세요",
    loading: "불러오는 중",
    invalid: "저장된 설정을 읽지 못했습니다",
    reset: "기본값으로",
  },

  errors: {
    rpcFailed: (message: string) => `요청 실패: ${message}`,
  },
  toastEnsure: "오퍼레이터를 시작했습니다",
  toastEnsurePending: "오퍼레이터 생성이 아직 끝나지 않았습니다. 화면의 오류를 확인한 뒤 다시 시도해 주세요",
  toastEnsureNone: "오퍼레이터를 시작하지 못했습니다",
  toastBrief: "브리핑을 요청했습니다",
  toastBriefRefused: "브리핑을 요청하지 못했습니다",
  toastFeedLossCleared: "표시된 피드 누락 내역을 확인했습니다",
  toastFeedLossNewer: "표시된 내역을 확인했습니다. 그 뒤에 생긴 새 내역이 남아 있습니다",
  toastBatchesCleared: (n: number) => `${n}건을 확인했습니다`,

  agoJustNow: "방금 전",
  agoMinutes: (n: number) => `${n}분 전`,
  agoHours: (n: number) => `${n}시간 전`,
  agoDays: (n: number) => `${n}일 전`,
  elapsedJustNow: "방금",
  elapsedMinutes: (n: number) => `${n}분째`,
  elapsedHours: (n: number) => `${n}시간째`,
  elapsedDays: (n: number) => `${n}일째`,
  inMinutes: (n: number) => `${n}분 뒤`,
  sidebarBadgeLabel: (actions: number, attention: number) => `승인 대기 동작 ${actions}개, 주의 필요 에이전트 ${attention}개`,
} as const;
