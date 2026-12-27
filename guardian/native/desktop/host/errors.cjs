'use strict';

const errors = {
  title_sync:['Name saved on this computer. It will sync on your next connected turn.','名称已保存在本机，下次联网对话时会自动同步。'],
  question_expired:['This question expired. Check the latest reply before continuing.','问题已超时，请先查看最新回复。'],
  question_invalid:['Could not display this question. Ask Agrippa to repeat it in chat.','无法显示这个问题，请让 Agrippa 在对话里重新提问。'],
  upgrade:['Update Central and reconnect to use encrypted sync.','请升级 Central 并重新连接，以恢复加密同步。'],
  attachment:['A pasted file changed, expired or cannot be verified. Remove its path or paste the file again before sending.','粘贴的文件已变化、已过期或无法核实。请删除路径或重新粘贴文件后再发送。'],
  restore:['Chat unchanged. Open Changes → Recovery history to check the files before retrying.','对话没有切换。请在「改动 → 恢复记录」中核对文件，然后重新预览。'],
  boundary:['The original context is unavailable. Copy this message to a draft.','无法读取这条消息当时的上下文。请复制到草稿。'],
  children:['Archive this conversation or delete its other versions first.','请归档此对话，或先移除它的子版本。'],
  storage:['Could not save your changes. Check disk space and restart Agrippa.','无法保存更改。请检查磁盘空间，再重启 Agrippa。'],
  workspace:['Choose a project folder instead of your home folder or a drive root.','请选择项目文件夹，不要选择个人主目录或磁盘根目录。'],
  vault:['Unlock your system keyring or enter the provider key again in Settings.','请解锁系统密钥库，或到设置里重新输入服务商密钥。'],
  model:['Choose an available model in Settings first.','请先在设置中选择可用模型。'],
  catalog:['Could not load models. Check the endpoint and credentials.','模型列表加载失败，请检查接口地址和凭据。'],
  endpoint:['Use HTTPS for a remote endpoint. Local models can use HTTP on localhost.','远程接口请使用 HTTPS。本机模型可以使用 localhost 的 HTTP 地址。'],
  signin:['Sign-in failed. Check your account and try again.','登录失败，请检查账号后重试。'],
  subscription:['Use one subscription per routing configuration.','同一套路由只能使用一个订阅账号。'],
  offline:['Sign in to Agrippa or switch to Local only.','请登录 Agrippa，或切换到仅本机模式。'],
  busy:['Finish the current work and resolve pending approvals first.','请先等当前任务完成，并处理待审批的操作。'],
  changed:['This item changed. Check its current state and try again.','内容已变化，请核对当前状态后重试。'],
  timeout:['No confirmation received yet. Check the current status before retrying.','尚未收到确认。请先核对当前状态，再决定是否重试。'],
  network:['Could not connect to Agrippa. Check your sign-in and connection.','无法连接 Agrippa，请检查登录信息和网络。'],
  runtime:['The local engine stopped. Check your model and the last turn before retrying.','本地引擎已停止。请先检查模型和上一轮结果，再决定是否重试。'],
  operation:['Could not confirm this turn. Check the model and saved status before trying again.','无法确认本轮结果，请检查模型和保存状态后再试。'],
  text:['Enter a shorter, nonempty message.','请输入非空内容，或缩短消息。'],
  invalid_text:['Text chat accepts up to 16 KB per message.','纯文字对话每条消息最多 16 KB。'],
  paused:['Resume or remove the paused messages first.','请先继续发送或移除队列中暂停的消息。'],
  queue:['The queue is full. Remove a message first.','队列已满，请先移除一条消息。'],
  sync:['Could not sync. Check your connection, selected devices and project folder.','同步失败，请检查网络连接、所选设备和项目文件夹。'],
  git:['Install Git and restart Agrippa before syncing a project.','请安装 Git 并重启 Agrippa，再同步项目。'],
  history:['Your project was restored. Some earlier messages could not be displayed. You can continue the conversation.','项目已恢复，部分历史消息暂时无法显示。可以继续对话。'],
  recovery:['Could not restore this snapshot. Refresh sync and check the preview.','无法恢复快照，请刷新同步并检查恢复预览。'],
  invalid:['Could not complete this action. Check your selection.','未能完成操作，请检查所选内容。'],
};
const recovery = {
  destination:['Choose a new location for the restored project.','请为恢复的项目选择新位置。'],
  enrollment:['Approve this device on an enrolled desktop first.','请先在已授权的电脑上批准这台设备。'],
  snapshot_changed:['A newer snapshot is available. Refresh sync and preview again.','已有新快照，请刷新同步并重新预览。'],
  no_snapshot:['No committed snapshot is available.','没有可恢复的已提交快照。'],
  runtime_build:['This snapshot needs the same runtime build as the original computer.','此快照需要与原电脑相同的运行时构建版本。'],
  extensions:['Activate the matching extensions before restoring.','请先启用与快照匹配的扩展。'],
  model_route:['Match the original model configuration before restoring.','请先配置与原会话一致的模型。'],
  lease:['The other computer still owns this session. Wait for it to release the session.','另一台电脑仍在使用此会话，请等它释放会话后重试。'],
  files:['Could not restore the files. Check disk space and permissions.','无法还原文件，请检查磁盘空间和权限。'],
  verification:['Snapshot verification failed. Files were not trusted.','快照校验失败，无法确认文件完整性。'],
};
function message(app,error) {
  const reason = error?.code === 'recovery' && recovery[error.detail];
  const labels = reason || errors[error?.code];
  return app.t(...(Array.isArray(labels) ? labels : errors.invalid));
}
module.exports = {message};
