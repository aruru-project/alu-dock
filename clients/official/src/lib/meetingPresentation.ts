import type { MeetingSummary } from '../../../../src/core/meeting'

export const verdictLabels = { agree: '同意', reserve: '保留意见', oppose: '反对' }
export const modeLabels = { auto: '自动讨论', manual: '手动讨论' }
export const modeHelp = {
  auto: '发出议题后，各自思考，首轮一起公开，再互相讨论。提交方案后自动审议。',
  manual: '发言只记入讨论。由你点名、请全体发言，或发起审议。',
}

export function meetingStatus(room: MeetingSummary) {
  if (room.confirmedVersion) return `已确认 · 第 ${room.confirmedVersion} 版`
  if (room.state !== 'active') return { ready: '待开始', quiet: '等待发言', paused: '已暂停', closed: '已结束' }[room.state]
  if (!room.phase) return '讨论中'
  return { independent: '独立思考中', discussion: '讨论中', answer: '回答提问', called: '点名发言', draft: '起草中', review: '审议中' }[room.phase]
}

export function meetingTime(date: string, withDate = false) {
  return new Date(date).toLocaleTimeString('zh-CN', {
    ...(withDate ? { month: 'short', day: 'numeric' } : {}), hour: '2-digit', minute: '2-digit',
  })
}
