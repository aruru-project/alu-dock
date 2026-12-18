const SAFE_ERROR_CODES = new Set([
  'meeting_not_found', 'meeting_closed', 'meeting_changed', 'meeting_member', 'meeting_not_invited', 'meeting_storage', 'meeting_too_large',
  'invalid_endpoint', 'pairing_timeout', 'pairing_invalid',
  'pairing_closed', 'busy', 'wrong_pin', 'expired', 'not_found', 'invalid_request',
  'host_certificate_mismatch', 'attachment_too_large', 'attachment_source_changed',
  'attachment_upload_cancelled', 'attachment_picker_failed', 'attachment_limit_exceeded',
  'attachment_source_unavailable', 'invalid_attachment_source', 'invalid_attachment_name',
  'connection_failed', 'registry_conflict', 'profile_conflict',
  'host_changed', 'persistent_command_unavailable',
  'host_not_found', 'host_already_saved', 'local_storage_unavailable', 'host_lifecycle_unavailable',
  'resource_unavailable', 'system_default_unavailable', 'model_catalog_unavailable', 'model_visibility_write_failed', 'child_models_write_failed', 'file_unavailable', 'deliverable_connection_failed', 'deliverable_list_failed', 'deliverable_verification_failed',
  'deliverable_write_failed', 'deliverable_commit_failed', 'deliverable_cleanup_failed', 'deliverable_picker_failed',
  'deliverable_location_unsupported', 'deliverable_location_unavailable',
  'saved_file_unavailable', 'saved_file_open_failed',
  'workspace_context_changed', 'workspace_not_active', 'workspace_entry_not_found',
  'workspace_entry_not_directory', 'workspace_entry_not_file', 'workspace_entry_unavailable',
  'workspace_file_too_large', 'workspace_changed', 'workspace_connection_failed',
  'workspace_storage_unavailable', 'workspace_read_interrupted', 'workspace_verification_failed', 'workspace_state_unavailable',
  'workspace_cache_unavailable', 'workspace_read_cancelled', 'workspace_read_invalid',
  'workspace_large_file_confirmation_required', 'workspace_preview_unsupported',
  'workspace_save_failed',
])

export interface UserErrorPresentation {
  message: string
  diagnostic?: string
}

interface DiagnosticContext {
  action: string
  request: string
}

/** The Host's or the native side's code for a failure; empty when it carries none. */
export function errorCode(cause: unknown): string {
  return cause && typeof cause === 'object' && 'code' in cause ? String(cause.code || '') : ''
}

function decodingReason(cause: unknown): string {
  if (!cause || typeof cause !== 'object') return ''
  if ('details' in cause && cause.details && typeof cause.details === 'object' && 'reason' in cause.details) {
    const reason = String(cause.details.reason || '').trim()
    if (reason) return reason
  }
  return 'message' in cause ? String(cause.message || '').trim() : ''
}

export function userErrorMessage(cause: unknown, fallback = '操作没有完成。请刷新状态后重试。') {
  if (cause && typeof cause === 'object') {
    const code = errorCode(cause)
    if (code === 'capability_missing') return '这台 Dock 尚不支持这项功能。请更新对应机器上的 Dock 后重试。'
    if (code === 'unsupported_protocol') return '当前客户端与这台 Dock 的协议版本不兼容。请更新 Dock，或使用与它匹配的客户端。'
    if (code === 'protocol_error') return '收到的数据无法识别。请刷新当前内容后重试。'
    if (code === 'client_error') return '客户端无法完成数据处理。请刷新当前内容后重试。'
    if (code === 'effect_unknown' || ('outcomeUnknown' in cause && cause.outcomeUnknown === true)) return '连接中断，没收到结果。请稍后再试。'
    if (code === 'query_timeout') return '这次读取超时，Work 没有因此停止。请稍后重试。'
    if (code === 'stale_runtime_generation') return '这个工作已重新启动或切换了会话。请确认当前会话后重试。'
    if (code === 'instance_host_lost') return '这个 Work 的运行连接已经中断。请从工作列表继续，或刷新状态。'
    if (code === 'project_trust_required') return '这项操作需要你确认是否信任项目目录。请从原入口重试，并在信任提示里选择或取消。'
    if (code === 'interaction_expired' || code === 'interaction_not_found') return '这个问题已经在其他窗口回答，或已经结束，不需要再处理。'
    if (code === 'invalid_tree_target') return '这个节点已不在当前 Session 中。请重新打开 Session Tree 后再选择。'
    // Directory picker (`workspace.list`) outcomes; the Host phrases them for its log, not the user.
    if (code === 'workspace_not_found') return '这个目录不存在。请检查路径，或返回上级目录。'
    if (code === 'workspace_not_directory') return '这个路径是文件，不是目录。请输入它所在的目录。'
    if (code === 'workspace_permission_denied') return '没有权限读取这个目录。请换一个目录。'
    if (code === 'workspace_too_large') return '这个目录里的项目太多，无法列出。请输入更具体的路径。'
    if (code === 'workspace_unavailable') return '无法打开这个目录。请检查路径后重试。'
    if (code === 'model_not_found') return '这个模型现在在这台机器上不可用。请换一个模型，或检查它的登录状态后重试。'
    if (code === 'persistent_unsupported') return '当前模型不支持持续模式。请改选支持的模型，或关闭持续模式再试。'
    // The personal assistant (card #295) on Main.
    if (code === 'assistant_busy') return '助手正在处理别的查询，请稍后再试。'
    if (code === 'assistant_unavailable') return '助手服务现在没有运行，这一步没有完成。请稍后重试。'
    if (code === 'assistant_document_changed') return '这份内容在别处被改过，这次没有保存。你的草稿还在，可以先读取最新内容再决定。'
    if (code === 'assistant_document_too_large') return '内容超过了一份的长度上限，没有保存。草稿还在，删短一些再存。'
    if (code === 'assistant_entry_not_found') return '这段对话已经找不到了。请重新搜索。'
    if (code === 'assistant_memory_changed') return '这条记忆刚被改过（可能是她自己或后台整理改的），这次没有改动。请看过现在的内容再改。'
    if (code === 'assistant_memory_not_found') return '没有找到这条记忆。请回到列表刷新后再试。'
    if (code === 'assistant_episode_changed') return '时间线的这一行刚被改过（可能是她自己或后台改的），这次没有改动。请看过现在的内容再改。'
    if (code === 'assistant_episode_not_found') return '没有找到时间线的这一行。请重新搜索后再试。'
    if (code === 'host_unreachable') return '无法连接这台 AluDock。请检查电脑状态、网络和保存的地址，然后重试。'
    if ('message' in cause && (!code || SAFE_ERROR_CODES.has(code))) {
      const message = String(cause.message || '').trim()
      if (message) return message
    }
    return fallback
  }
  return fallback
}

/** Continue cannot offer the inactive Work's model picker or Reload as a repair. */
export function continueErrorMessage(cause: unknown) {
  const code = errorCode(cause)
  const failure = cause as { outcomeUnknown?: boolean; message?: string } | null
  if (failure?.outcomeUnknown || code === 'effect_unknown') return '没能确认这个 Work 是否已继续。请先查看当前状态；不要直接重复继续。原 Work 和会话保留。'
  if (code === 'model_not_found') return '这个模型现在不可用。请在 Main 上恢复这个模型的配置或登录，再继续这个 Work；原会话保留。'
  // Reopen returns producer-owned startup diagnoses under this code, not an
  // arbitrary extension exception (those remain in the machine's Dock log).
  if (code === 'runtime_unavailable' && failure?.message) return failure.message
  if (code === 'request_failed') return 'Work 没有启动成功。请在 Work 所在机器查看 Dock 日志，检查扩展和配置后继续；原会话保留。'
  if (code === 'instance_busy') return '这个 Work 还在处理前一次操作。请查看当前状态，不需要另建 Work。'
  return userErrorMessage(cause, '这个 Work 还没有恢复。请查看当前状态和下方详情，处理后继续同一个 Work。')
}

export function userErrorPresentation(
  cause: unknown,
  fallback?: string,
  diagnosticContext?: DiagnosticContext,
): UserErrorPresentation {
  const code = errorCode(cause)
  if (!diagnosticContext || (code !== 'protocol_error' && code !== 'client_error')) {
    return { message: userErrorMessage(cause, fallback) }
  }

  const message = code === 'protocol_error'
    ? `${diagnosticContext.action}时，收到的数据无法识别。请重试。`
    : `${diagnosticContext.action}时，客户端无法完成数据处理。请重试。`
  const reason = decodingReason(cause)
  if (!reason) return { message }
  return {
    message,
    diagnostic: [
      `操作：${diagnosticContext.action}`,
      `请求：${diagnosticContext.request}`,
      `错误代码：${code}`,
      `原因：${reason}`,
    ].join('\n'),
  }
}
