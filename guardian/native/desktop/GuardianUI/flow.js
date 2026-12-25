'use strict';

function localText(en, zh) { return useChinese() ? zh : en; }

const answerDrafts = new Map();
const chosenLabels = new Map();

function questionFor(owner) {
  return list(state.pendingQuestions).find(item => item.gatewaySessionID === owner);
}
function nextQuestion(request) {
  return list(request?.questions).find(q => !Object.hasOwn(request.answers || {}, q.qid));
}
function questionKey(request, question) { return 'answer:' + request.id + ':' + question.qid; }
function fieldForQuestion(request, q) { return document.getElementById(questionKey(request, q)); }
function liveQuestion(id, qid) {
  const request = list(state.pendingQuestions).find(item => item.id === id);
  const q = nextQuestion(request);
  if (!q || q.qid !== qid || ![active()?.id,task()?.id].includes(request.gatewaySessionID)) return;
  const draft = answerDrafts.get(id);
  if (!draft || draft.pending || draft.qid !== qid || cancellingTurn(request.gatewaySessionID)) return;
  return {request,q,draft,field:fieldForQuestion(request,q)};
}
function cleanChoice(value) { return value.replace(/\s*\(Recommended\)\s*$/i,'').trim(); }
function answerText(q, draft, text) {
  const value = (text || '').trim();
  const values = list(q.choices).filter((_, i) => draft.selected.has(i)).map(cleanChoice).filter(Boolean);
  if (!q.multi_select) return value || values[0] || '';
  if (value) values.push(value);
  return values.length ? JSON.stringify([...new Set(values)]) : '';
}
function chooseAnswer(id,qid,index) {
  const live = liveQuestion(id,qid);
  if (!live || !live.q.choices?.[index]) return;
  const {draft, q, field} = live;
  const remove = draft.selected.has(index);
  if (!q.multi_select) {
    draft.selected.clear();
    if (field) field.value = '';
  }
  if (remove) draft.selected.delete(index);
  else draft.selected.add(index);
  render();
}
function submitQuestion(id,qid,skip = false) {
  const live = liveQuestion(id,qid);
  if (!live) return;
  const {request,q,draft,field} = live;
  const answer = skip ? '' : answerText(q,draft,field?.value);
  if (!skip && !answer) { field?.focus(); return; }
  draft.label = !skip && request.questions.length===1 && !field?.value.trim() ?
    list(q.choices).filter((_,i)=>draft.selected.has(i)).map(cleanChoice).join('、').slice(0,96) : '';
  draft.pending = true;
  const target = {id, sessionID:request.gatewaySessionID};
  const posted = request.questions.length > 1
    ? send('clarify.lock',{...target,qid,answer})
    : send('clarify.answer',{...target,answers:{[qid]:answer}});
  if (!posted) { draft.pending = false; render(); }
}
function skipQuestion(id,qid) { submitQuestion(id,qid,true); }
function cancelQuestion(id,qid) {
  const live = liveQuestion(id,qid);
  if (!live) return;
  const sessionID = live.request.gatewaySessionID;
  const turn = runningSubmit(sessionID);
  live.draft.pending = true;
  const posted = turn ? send('conversation.cancel',{sessionID,operationID:turn.id}) : send('clarify.cancel',{id,sessionID});
  if (!posted) { live.draft.pending = false; render(); }
}
function answerInput(field) {
  if (!field.dataset.question) return;
  const live = liveQuestion(field.dataset.question,field.dataset.qid);
  if (!live) return;
  const {q, draft} = live;
  const card = field.closest('.question-card');
  if (field.value.trim() && !q.multi_select) {
    draft.selected.clear();
    card?.querySelectorAll('.answer-choice').forEach(node => node.setAttribute('aria-pressed','false'));
  }
  const submit = card?.querySelector('[data-call="submitQuestion"]');
  if (submit) submit.disabled = !answerText(q,draft,field.value);
}
function reconcileQuestions() {
  for (const [owner,label] of chosenLabels) if (state.questionReceipts?.[owner]?.id!==label.id) chosenLabels.delete(owner);
  for (const [id, draft] of answerDrafts) {
    const live = list(state.pendingQuestions).find(item => item.id === id);
    if (nextQuestion(live)?.qid === draft.qid && live.gatewaySessionID === draft.owner) continue;
    const ack=state.questionReceipts?.[draft.owner];
    if (draft.pending && draft.label && ack?.id===id && ack.status==='answered') chosenLabels.set(draft.owner,{id,text:draft.label});
    discardDrafts('answer:' + id + ':');
    answerDrafts.delete(id);
  }
}
function questionFailure(action) {
  if (action.startsWith('clarify') || ['conversation.cancel','conversation','store.save'].includes(action)) {
    for (const draft of answerDrafts.values()) draft.pending = false;
  }
}
function answerSummary(question, answer) {
  if (!answer) return localText('Skipped','已跳过');
  if (question.multi_select) {
    try { return JSON.parse(answer).join(' · '); } catch {}
  }
  return answer;
}
function questionCard(request) {
  const q = nextQuestion(request);
  if (!q) return '';
  const {id,questions,answers,gatewaySessionID:owner} = request;
  const key = questionKey(request,q);
  if (!answerDrafts.has(id)) answerDrafts.set(id,{owner,qid:q.qid,selected:new Set(),pending:false});
  const draft = answerDrafts.get(id);
  const field = draftNodes.get(key);
  const cancelling = cancellingTurn(owner);
  const waiting = draft.pending || cancelling;
  const locked = waiting ? 'disabled' : '';
  const selection = answerText(q,draft,field?.value);
  const args = [id,q.qid];
  const answered = questions.filter(item => Object.hasOwn(answers || {},item.qid));
  const prior = answered.length ? `<details class="answer-history" data-detail-key="confirmed:${esc(id)}"><summary>${esc(localText('Confirmed','已确认'))} · ${answered.length}</summary>${answered.map(item=>`<div>${esc(item.question)} <strong>${esc(answerSummary(item,answers[item.qid]))}</strong></div>`).join('')}</details>` : '';
  const options = list(q.choices).map((choice,index) => {
    const value = cleanChoice(choice);
    const badge = value !== choice.trim() ? `<span class="recommendation">${localText('Suggested','推荐')}</span>` : '';
    return uiButton(`<span class="answer-mark" aria-hidden="true"></span><span>${esc(value)}</span>${badge}`,'chooseAnswer',[...args,index],'answer-choice',`aria-pressed="${draft.selected.has(index)}" ${locked}`);
  }).join('');
  const last = answered.length === questions.length - 1;
  const label = cancelling ? localText('Stopping…','取消中…') : waiting ? tr('Sending…') : last ? localText('Answer & continue','回答并继续') : localText('Confirm & next','确认并继续');
  const placeholder = options ? q.multi_select ? localText('Add another answer…','也可以补充自己的答案…') : localText('Or write your own answer…','或者自己回答…') : localText('Write your answer…','写下你的回答…');
  return `<section class="question-card" tabindex="-1" role="group" aria-labelledby="title-${esc(key)}">
    <header><strong role="status">${icon('question')}${localText('Waiting for you','等你回答')}</strong><span>${q.multi_select ? localText('Select any · ','可多选 · ') : ''}${answered.length + 1} / ${questions.length}</span></header>
    ${prior}<label class="question-title" id="title-${esc(key)}" for="${esc(key)}">${esc(q.question)}</label>
    ${options ? `<div class="answer-choices ${q.multi_select ? 'multi' : ''}">${options}</div>` : ''}
    <textarea class="answer-text" id="${esc(key)}" data-question="${esc(id)}" data-qid="${esc(q.qid)}" data-draft="${esc(key)}" rows="1" placeholder="${esc(placeholder)}" ${locked}></textarea>
    <footer>${uiButton(localText('Skip','跳过'),'skipQuestion',args,'secondary',locked)}${uiButton(tr('Cancel this turn'),'cancelQuestion',args,'secondary',locked)}
      ${uiButton(esc(label)+icon('next'),'submitQuestion',args,'primary',locked || !selection ? 'disabled' : '')}</footer>
  </section>`;
}
function focusQuestion() {
  const card = document.querySelector('.thread .question-card');
  card?.scrollIntoView?.({block:'center'});
  (card?.querySelector('.answer-choice') || card?.querySelector('.answer-text'))?.focus({preventScroll:true});
}
function focusPlanNote(id) {
  if (active()?.id!==id || !runningSubmit(id)?.canSteer) return;
  document.getElementById('prompt')?.focus({preventScroll:true});
}
const flowHandlers = {chooseAnswer,submitQuestion,skipQuestion,cancelQuestion,focusQuestion,focusPlanNote};

function runningSubmit(id) {
  return list(state.conversationIntents).find(op=>op.conversationID === id && op.kind === 'submit' &&
    ['pending','running'].includes(op.status));
}
function cancellingTurn(id) {
  return list(state.conversationIntents).some(op=>op.kind==='submit' && op.conversationID===id && op.status==='cancel_requested');
}
function pendingCommand(id) {
  return list(state.pendingApprovals).some(item => item.gatewaySessionID === id);
}
function activityName(step, isCurrent = false) {
  const phase = step.phase || 'thinking';
  const file = step.subject ? ' · '+step.subject : '';
  if (phase !== 'tool') return !isCurrent && ['thinking','starting','writing','ready','waiting'].includes(phase) ? '' : processLabel(phase)+file;
  const name = String(step.detail || '').trim().replace(/^Using\s+/i,'');
  const labels = {
    read_file:'reading', search_files:'searching', patch:'writing_file', write_file:'writing_file',
    edit_file:'writing_file', apply_patch:'writing_file', terminal:'running',
  };
  if (Object.hasOwn(labels,name)) return processLabel(labels[name])+file;
  if (name === 'clarify') return isCurrent ? localText('Continuing','继续处理') : '';
  if (name === 'todo_list') return isCurrent ? localText('Updating plan','更新计划') : '';
  if (/^web_(search|extract)$/.test(name)) return localText('Checking sources','查阅资料');
  if (name === 'skill_view') return localText('Reading instructions','查看操作说明');
  if (name === 'execute_code') return localText('Running code','运行代码');
  if (name === 'delegate_task') return localText('Working on a subtask','处理子任务');
  return /^[\w.-]{1,80}$/.test(name) ? localText('Using ','使用 ') + name : processLabel('tool');
}
function progressSteps(status) {
  const actions = [];
  for (const step of list(status?.steps)) {
    const name = activityName(step).replace(/^正在/,'');
    if (!name) continue;
    if (actions.at(-1)?.name === name) actions.at(-1).count++;
    else actions.push({name,count:1});
  }
  return actions.map(({name,count})=>esc(name)+(count>1?' × '+count:'')).join(' · ');
}
function planSteps(todos) {
  if (!todos.length) return '';
  const label = {
    completed:localText('Done','已完成'),in_progress:localText('In progress','进行中'),
    cancelled:localText('Cancelled','已取消'),pending:localText('Next','待处理'),
  };
  return `<ol class="plan-list">${todos.map((item,i)=>{
    const phase = Object.hasOwn(label,item.status) ? item.status : 'pending';
    const marker = phase === 'completed' ? icon('check') : phase === 'cancelled' ? '–' : i + 1;
    return `<li class="${phase}" ${phase === 'in_progress' ? 'aria-current="step"' : ''}><span aria-hidden="true">${marker}</span><span><span class="sr-only">${label[phase]} </span>${esc(item.content)}</span></li>`;
  }).join('')}</ol>`;
}
function receiptMarkup(id) {
  const status = state.questionReceipts?.[id]?.status;
  const text = {answered:localText('Answered','已回答'),skipped:localText('Skipped','已跳过'),expired:localText('Question expired','提问已过期'),cancelled:localText('Question withdrawn','提问已撤回')}[status];
  const label=status==='answered' && chosenLabels.get(id)?.text;
  return text ? `<div class="answer-receipt" role="status">${icon(status === 'answered' ? 'check' : 'question')}<span>${esc(label?text+' · '+label:text)}</span></div>` : '';
}
function runtimeStatusMarkup(id) {
  const request = questionFor(id);
  if (request) return questionCard(request);
  if (cancellingTurn(id)) return '';
  const status = state.runtimeStatuses?.[id];
  const plan = state.plans?.[id], todos = list(plan?.todos);
  const live = !!status?.active;
  const receipt = receiptMarkup(id);
  const turn = runningSubmit(id);
  if (!status && !todos.length) return receipt;
  const approvals = pendingCommand(id);
  const steps = progressSteps(status);
  if (!live && !todos.length && !steps) return receipt;
  if (approvals) return receipt;
  const current = todos.find(step=>step.status === 'in_progress');
  const total = todos.filter(step=>step.status !== 'cancelled').length;
  const finished = todos.filter(step=>step.status === 'completed').length;
  const activity = status ? activityName(status,true) : '';
  let title = activity;
  if (!live) {
    title = status?.phase === 'error' ? tr('Stopped') :
      total > finished ? localText('Plan with unfinished steps','计划仍有未完成项') :
      total ? localText('Plan complete','计划已完成') : localText('Activity','处理记录');
  } else if (plan?.phase === 'planning') title = localText('Planning automatically','自动规划中');
  else if (current) title = current.content+(status.subject && !current.content.includes(status.subject)?' · '+status.subject:'');
  const counter = total ? `<span class="plan-count">${finished} / ${total}</span>` : '';
  const started = status?.startedAt || status?.updatedAt;
  const elapsed = live && started ? `<span class="process-elapsed" data-started="${esc(started)}" aria-hidden="true">${processElapsed(started)}</span>` : '';
  const stop = live && turn ? button(tr('Check status'),'conversation.reconcile',{operationID:turn.id},{className:'secondary'}) +
    button(tr('Cancel this turn'),'conversation.cancel',{sessionID:id,operationID:turn.id},{className:'secondary turn-stop'}) : '';
  const overview=live && current ? `<span class="plan-title">${localText('Working through the plan','执行计划')}</span>` : '';
  const heading = `<span class="step-title" role="status">${esc(title)}</span>${overview}${counter}${elapsed}`;
  const now = live && title!==activity && !['thinking','writing','starting','ready'].includes(status.phase) && activity;
  const activityLine = steps || (now ? esc(now) : '');
  const adjust = live && turn?.canSteer && todos.length && active()?.id===id && !task() && !steerBlock(active()) ?
    uiButton(icon('edit')+localText('Change the plan · Type below and click Add now','调整计划 · 在下方写好要求，点「现在补充」'),
      'focusPlanNote',[id],'plan-note') : '';
  const more = planSteps(todos) + (activityLine ? `<div class="activity-list">${activityLine}</div>` : '') + adjust;
  const line = more ? `<details data-detail-key="trace:${esc(id)}:${live?'progress':'result'}"><summary id="progress-${esc(id)}">${icon('down')}${heading}</summary>${more}</details>` : `<div class="brief-progress">${heading}</div>`;
  return `${receipt}<div tabindex="-1" class="turn-progress ${live ? 'active' : ''}">${line}${stop}</div>`;
}

function taskCenter(parents, tasks) {
  const groups = new Map([
    ['waiting',[localText('Needs you','等你处理'),[]]],
    ['running',[localText('Working','进行中'),[]]],
    ['review',[localText('Check result','核对结果'),[]]],
    ['failed',[localText('Stopped','已停止'),[]]],
  ]);
  const recent = new Map(list(state.conversationIntents).map(item=>[item.conversationID,item]));
  for (const item of [...parents.values(),...tasks]) {
    const side = !parents.has(item.id), last = recent.get(item.id);
    const category = questionFor(item.id) || pendingCommand(item.id) ? 'waiting'
      : state.runtimeStatuses?.[item.id]?.active || (side && ['running','ending','intervened','summarizing'].includes(item.state)) ||
        ['running','pending','cancel_requested'].includes(last?.status) ? 'running'
      : last?.status === 'failed' || item.state === 'failed' ? 'failed'
      : (last && operationUnresolved(last)) || (side && item.state === 'completed') ? 'review' : '';
    if (!category) continue;
    const title = (side ? conversationTitle(parents.get(item.sessionID)) + ' / ' : '') + conversationTitle(item);
    groups.get(category)[1].push(button(esc(title),side?'task.select':'session.select',{id:item.id},{className:'task-link',label:title}));
  }
  const counts = [...groups].map(([key,[name,items]])=>items.length ? `<span class="${key}">${name} ${items.length}</span>` : '').join('');
  if (!counts) return '';
  const links = [...groups.values()].map(([name,items])=>items.length ? `<h2 class="list-heading">${name}</h2>${items.join('')}` : '').join('');
  return `<details class="task-center" data-detail-key="task-center"><summary>${icon('down')}${counts}</summary>${links}</details>`;
}

function followTurn(id) {
  const asking = questionFor(id);
  if (!asking && (!state.runtimeStatuses?.[id]?.active || pendingCommand(id) || cancellingTurn(id))) return '';
  const label = asking ? localText('Go to question','前往问题') : localText('Go to progress','查看进度');
  const text = icon(asking?'question':'down') + `<span>${label}</span>`;
  return `<div class="follow-turn" hidden>${uiButton(text,asking?'focusQuestion':'showTurn',[],'secondary',tip(label))}</div>`;
}
function updateTurnJump() {
  const control = document.querySelector('.follow-turn');
  if (!control) return;
  const thread = document.querySelector('.thread');
  const card = thread?.querySelector('.question-card') || thread?.querySelector('.turn-progress.active');
  if (!card?.getBoundingClientRect) { control.hidden = true; return; }
  const rect = card.getBoundingClientRect();
  const pane = thread.getBoundingClientRect();
  control.hidden = rect.top < pane.bottom - Math.min(rect.height, 46) && rect.bottom > pane.top;
  const title = card.querySelector('.step-title');
  const text = control.querySelector('span');
  if (!control.hidden && title && text.textContent !== title.textContent) text.textContent = title.textContent;
}
document.addEventListener('scroll',event=>{
  if (event.target.classList?.contains('thread')) updateTurnJump();
},true);
