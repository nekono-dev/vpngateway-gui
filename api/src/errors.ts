// 責務: proxy-client（UDS経由のプロキシ通信）で発生しうるエラーを分類するためのエラークラス群。
//分類（502/422/504）にそのまま対応する。

export class ProxyUnavailableError extends Error {}

// Gateway の制御の通信そのものに届かない（再起動中など）。段コンテナの停止（502）とは区別する。
export class GatewayUnreachableError extends ProxyUnavailableError {}

export class ProxyTimeoutError extends Error {}

export class GatewayProtectionMismatchError extends Error {}

export class CommandExecutionError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number,
    public readonly stderr: string,
  ) {
    super(message);
  }
}

// プラン制限を理由にCLIが失敗した（プロファイルの`restrictedPattern`に一致した）場合のエラー。
// 通常の実行失敗（CommandExecutionError→422）とは区別して403で通知する
export class OperationRestrictedError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number,
    public readonly stderr: string,
  ) {
    super(message);
  }
}

// プロファイルがその操作に対応するアクションを持たない（プロバイダ非対応）場合のエラー。501で通知する。
export class OperationUnsupportedError extends Error {}

// ベンダーの切替中に、ベンダーに対する他の操作（接続・ログイン等）が来た場合のエラー。409で通知する
// （切替の途中状態に対して操作を実行して、切替前後どちらのベンダーへ作用するか曖昧になるのを避けるため）。
export class ProviderSwitchingError extends Error {}

// Web UI利用者のセッションCookieが欠如・不正・期限切れの場合のエラー。401で通知する。
export class UnauthenticatedError extends Error {}

// `PUT /v1/operator`でusername・newPasswordのいずれも指定しなかった場合のエラー。400で通知する。
export class OperatorValidationError extends Error {}

// 単一管理者アカウントが既に作成済みの状態で`POST /v1/operator`が呼ばれた場合のエラー。409で通知する。
export class OperatorAlreadyConfiguredError extends Error {}

// ログイン試行・パスワード変更の失敗回数が、送信元IPごとの制限を超えた場合のエラー。429で通知する。
export class RateLimitedError extends Error {}

// 設定の動作検証の実行中に、別の検証の開始が要求された場合のエラー。409で通知する。
export class VerificationRunningError extends Error {}

// ゲートウェイ機の再起動の依頼用ディレクトリが無い・書き込めない（ホスト側の仕組みが未導入）場合のエラー。503で通知する。
export class HostControlUnavailableError extends Error {}

// ゲートウェイ機の再起動がすでに依頼済み（依頼ファイルが残っている）場合のエラー。409で通知する。
export class RebootAlreadyRequestedError extends Error {}
