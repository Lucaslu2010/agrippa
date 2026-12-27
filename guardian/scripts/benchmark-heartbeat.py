"""Isolated desktop heartbeat benchmark. Run via .venvs/agrippa-harness/bin/python."""
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'agrippa-runtime'))


def measure(fn):
    t = time.perf_counter_ns()
    fn()
    return (time.perf_counter_ns()-t)/1e6


def paired(baseline, candidate):
    samples = [[], []]
    for i in range(32):
        for j in [i%2,1-i%2]:
            elapsed = measure((baseline,candidate)[j])
            if i >= 2:
                samples[j].append(elapsed)
    return [round(sorted(values)[28],3) for values in samples]


def benchmark(root, home):
    from agrippa_state import SessionDB
    from cron.jobs import get_due_jobs
    from guardian_harness.conversation_store import ConversationStore
    from guardian_harness.project_files import Project, root_key
    from guardian_harness.project_history import History, TurnRecorder
    from guardian_harness.watch import evaluate
    from guardian_harness.watch_repair import _scope
    from guardian_harness.work_journal import inspect, record
    from tools.approval_context import set_current_observability_context, reset_current_observability_context

    db = SessionDB(db_path=home/'state.db')
    store=ConversationStore(db)
    project=Project(root,root_key(root),home)
    history=History(store,project,'work')
    def startup(conn):
        conn.execute('CREATE TABLE agrippa_project_bindings(conversation_id TEXT PRIMARY KEY,project TEXT)')
        conn.execute("INSERT INTO agrippa_project_bindings VALUES ('work',?)",(project.key,))
        conn.execute("INSERT INTO agrippa_conversations VALUES ('work','sid',NULL,'fingerprint',?,'fixture')",(str(root),))
        store.reserve(conn,'oid','submit','work',{})
    store.write(startup)
    r=TurnRecorder(history,'oid','sid')
    def bytes_used():
        return store.rows('PRAGMA page_size')[0]['page_size']*store.rows('PRAGMA page_count')[0]['page_count']
    # Ten thousand tool events populate the same operation and indexes used by the inspector.
    start=bytes_used()
    store.write(lambda c:c.executemany('INSERT INTO agrippa_work_calls '
        '(operation_id,call_id,tool,args,started_ms,result,ended_ms) VALUES (?,?,?,?,?,?,?)',
        [('oid',str(i),'read_file','{"path":"report.txt"}',i,'{"lines":10}',i+1) for i in range(10000)]))
    result={'bytes_per_1000':(bytes_used()-start)//10}
    data=b'1'*10240
    target=root/'report.txt'
    target.write_bytes(data)
    def edit(include):
        call=str(uuid4())
        args={'path':target.name}
        if include:
            record(r,call,'write_file',args)
        token=set_current_observability_context(tool_call_id=call if include else None)
        try:
            before=project.capture(target.name)
            replacement=(b'2' if before.data[:1]==b'1' else b'1')*10240
            seq=history.stage('oid',target.name,None,before,replacement)
            target.write_bytes(replacement)
            history.finish(seq,project.capture(target.name),None)
        finally:
            reset_current_observability_context(token)
        if include:
            record(r,call,'write_file',args,'{"success":true}',complete=True)
    result['write']=paired(lambda:edit(False),lambda:edit(True))
    def search():
        assert store.conversation('work')
    def lookup():
        assert inspect(r,{'view':'call','tool_call_id':'9999'})['calls']
    result['lookup']=paired(search,lookup)
    result['timeline']=paired(search,lambda:inspect(r,{'view':'timeline'}))
    target.write_text('down')
    watch=dict(id=str(uuid4()),workspace=str(root),source=str(target),model='',interval='5m',contains='down',enabled='true')
    state=evaluate(watch,{})
    assert state['status']=='open'
    def scan():
        for _ in range(100):
            result=evaluate(watch,state)
            assert not result['error'] and result['issueID']==state['issueID']
    result['cron_scan100']=paired(get_due_jobs,scan)
    rule=dict(id=str(uuid4()),model='test/local',target=target.name,prompt='verify',before='down',after='up',
              expires='2099-01-01T00:00:00Z')
    payload=dict(watch=watch,rule=rule,previous=dict(state,status='running'))
    result['sample_grant']=paired(lambda:evaluate(watch,{}),lambda:_scope(payload))
    db.close()
    print('30 paired samples, p95 ms',json.dumps(result))


if __name__=='__main__':
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp).resolve()
        for p in ['home','project']:
            (root/p).mkdir(mode=0o700)
        os.environ.update(AGRIPPA_HOME=str(root/'home'),HOME=str(root),GUARDIAN_HARNESS='1')
        benchmark(root/'project',root/'home')
