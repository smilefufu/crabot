import i18n from '../../i18n'

/** snake_case 校验：必须以小写字母开头，后接小写字母 / 数字 / 下划线 */
export function isValidSubagentName(name: string): boolean {
  return /^[a-z][a-z0-9_]*$/.test(name)
}

/** Tab 2 「插入 example 模板」内容 */
export function getWhenToUseExampleTemplate(): string {
  return i18n.t('agents:subagents.editor.whenToUse.template')
}

/** Tab 3 「插入边界默认条款」内容 */
export function getRoleBoundaryTemplate(): string {
  return i18n.t('agents:subagents.editor.workflow.boundaryTemplate')
}
