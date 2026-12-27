import base64
from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import threading

import pytest

from agrippa_constants import get_agrippa_home
from agrippa_state import SessionDB
from guardian_harness.conversations import manager
from tools import file_state
from tools.environments.local import LocalEnvironment
from tools.file_operations import ShellFileOperations
from tui_gateway import server
from tui_gateway.transport import bind_transport, current_transport, reset_transport


class Desktop:
    def __init__(self, root):
        self.root = root
        self.coordinator = manager(server)
        self.session = self.attach('a')

    def attach(self, cid):
        session = {'_agrippa_conversation': cid, 'session_key': cid + '-stored', 'explicit_cwd': True, 'cwd': str(self.root),
                   'history_lock': threading.Lock(), 'transport': current_transport()}
        server._sessions[cid] = session
        co = self.coordinator
        co.store.write(lambda db: db.execute('INSERT OR IGNORE INTO agrippa_conversations VALUES (?,?,?,?,?,?)',
                                             (cid, cid + '-stored', None, co.fingerprint, str(self.root), cid)))
        co.open({'conversation_id': cid, 'cwd': str(self.root), 'require_existing': True})
        return session

    def call(self, name, *, cid='a', error=None, **params):
        frame = server.handle_request({'jsonrpc': '2.0', 'id': 1, 'method': 'agrippa.workspace.' + name,
                                       'params': {'conversation_id': cid, **params}})
        if error:
            assert frame['error']['code'] == 4704, frame
            assert frame['error']['data']['reason'] == error, frame
            return
        assert 'result' in frame, frame
        result = frame['result']
        assert result['conversation_id'] == cid
        return result

    @contextmanager
    def turn(self, oid, *, cid='a'):
        from guardian_harness.project_history import record_turn
        store = self.coordinator.store
        store.write(lambda db: store.reserve(db, oid, 'submit', cid, {'text': 'fixture'}))
        session = server._sessions[cid]
        session['_agrippa_operation'] = oid
        try:
            with record_turn(session), file_state.editing_as(session['session_key']):
                yield self.ops
        finally:
            session.pop('_agrippa_operation')
            store.finish(oid, 'complete')

    def git(self, *argv):
        return subprocess.check_output(['git', '-c', 'user.name=Test', '-c', 'user.email=local@example.invalid',
                                        '-c', 'core.hooksPath=', *argv], cwd=self.root, text=True).strip()


@pytest.fixture
def desktop(tmp_path, monkeypatch):
    root = (tmp_path / '示范 项目').resolve()
    root.mkdir()
    home = Path(get_agrippa_home())
    db = SessionDB(db_path=home / 'state.db')
    monkeypatch.setenv('GUARDIAN_HARNESS', '1')
    monkeypatch.setattr(server, '_get_db', lambda: db)
    monkeypatch.setattr(server, '_sessions', {})
    token = bind_transport(object())
    try:
        desk = Desktop(root)
        yield desk
    finally:
        reset_transport(token)
        db.close()


@pytest.fixture
def editing(desktop):
    env = LocalEnvironment(cwd=str(desktop.root))
    desktop.ops = ShellFileOperations(env)
    try:
        yield desktop
    finally:
        env.cleanup()


def test_draft_scoped_tree_search_line_and_image_version_and_ignored_files(desktop, tmp_path):
    root, call = desktop.root, desktop.call
    docs = root / '新 文件'
    docs.mkdir()
    page = docs / '欢迎 信.md'
    page.write_text('一\n二\n三\n四\n', encoding='utf-8')
    (root / '.gitignore').write_text('*.local\nhidden/\n')
    (docs / '.gitignore').write_text('ignored.md\n')
    for name in ['.env', '.env.local', 'token.key', 'abc.local', 'auth.json', '新 文件/ignored.md']:
        (root / name).write_text('test')
    (root / 'hidden').mkdir()
    (root / 'hidden' / 'private').write_text('test')
    (root / 'private.txt').write_text('-----BEGIN PRIVATE KEY-----\nfixture')
    (root / 'blob.dat').write_bytes(b'\0\x02\xff')
    image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    (root / 'logo.png').write_bytes(base64.b64decode(image))
    assert {e['name'] for e in call('list')['entries']} == {'.gitignore', docs.name, 'private.txt', 'blob.dat', 'logo.png'}
    hit, = call('search', query='欢迎 信')['entries']
    assert hit['path'] == '新 文件/欢迎 信.md'
    assert hit['path'] in {e['path'] for e in call('list', path=docs.name)['entries']}
    assert call('read', path='logo.png')['data_url'] == 'data:image/png;base64,' + image
    assert call('read', path='blob.dat')['kind'] == 'binary'
    first = call('read', path=hit['path'], start_line=2, limit=2)
    assert first['text'].splitlines() == ['二', '三'] and first['next_line'] == 4
    page.write_text('manual replacement')
    call('read', path=hit['path'], version=first['version'], error='changed')
    for bad in ['../x', '/etc/passwd', 'a\\b', '.env', 'auth.json', '.git/config', 'abc.local', 'hidden/private',
                '新 文件/ignored.md', 'private.txt', 'blob.dat:stream', '.ssh/id_rsa']:
        call('read', path=bad, error='path')
    call('list', cid='missing', error='unavailable')
    other = bind_transport(object())
    try:
        call('list', error='unavailable')
    finally:
        reset_transport(other)
    desktop.session['cwd'] = str(tmp_path)
    call('list', error='changed')


def test_no_link_or_replaced_project_can_redirect_reads(desktop, tmp_path):
    root = desktop.root
    outside = tmp_path / 'outside'
    outside.mkdir()
    (outside / 'x').write_text('only outside')
    (root / 's').symlink_to(outside, target_is_directory=True)
    (root / 't').symlink_to(outside / 'x')
    (root / 'h').hardlink_to(outside / 'x')
    assert desktop.call('search', query='')['entries'] == []
    for path in ['s/x', 't', 'h']:
        desktop.call('read', path=path, error='path')
    desktop.call('list', path='s', error='path')
    root.rename(tmp_path / 'original')
    root.mkdir()
    desktop.call('list', error='changed')


def test_project_diff_includes_manual_staged_untracked_and_worktree_uses_only_head(desktop):
    root, call = desktop.root, desktop.call
    desktop.git('init', '-q')
    (root / 'tracked.txt').write_text('old\n')
    (root / 'before.md').write_text('previously named file\n')
    desktop.git('add', '.')
    desktop.git('commit', '-qm', 'fixture')
    desktop.git('mv', 'before.md', 'after.md')
    (root / 'tracked.txt').write_text('manual\n')
    (root / 'new 文档.md').write_text('untracked\n')
    (root / '.env').write_text('not public')
    result = call('changes', scope='project')
    files = {f['path']: f for f in result['files']}
    assert result['git'] and result['dirty'] and result['branch'] == desktop.git('branch', '--show-current')
    assert set(files) == {'tracked.txt', 'after.md', 'new 文档.md'}
    assert files['after.md']['old_path'] == 'before.md' and files['after.md']['status'] == 'renamed'
    assert all(not f['restorable'] and f['source'] == 'project' for f in files.values())
    delta = call('changes', scope='project', path='tracked.txt')['diff']
    assert '-old' in delta and '+manual' in delta
    assert '+untracked' in call('changes', scope='project', path='new 文档.md')['diff']
    tree = call('worktree')
    target = Path(tree['path'])
    assert target.parent == root.parent and target != root
    assert tree['commit'] == desktop.git('rev-parse', 'HEAD')
    assert tree['branch'] == desktop.git('-C', str(target), 'branch', '--show-current')
    assert (target / 'tracked.txt').read_text() == 'old\n' and not (target / 'new 文档.md').exists()
    assert (root / 'tracked.txt').read_text() == 'manual\n'


def test_multi_turn_restore_is_selective_and_undo_preserves_later_edits(editing):
    d, call, root = editing, editing.call, editing.root
    a, b, c = [root / name for name in ('a.txt', 'b.txt', 'notes.txt')]
    a.write_text('personal change\n')
    c.write_text('unrelated')
    with d.turn('first') as ops:
        assert not ops.write_file(str(a), 'one\n').error
        assert not ops.write_file(str(b), 'two\n').error
    with d.turn('second') as ops:
        assert ops.patch_replace(str(a), 'one', 'three').success
    with d.turn('third') as ops:
        assert not ops.write_file(str(root / 'other.html'), 'four\n').error
    first = call('changes', scope='turn', operation_id='first', path='a.txt')
    assert '-personal change' in first['diff'] and '+one' in first['diff'] and '+three' not in first['diff']
    assert {f['path'] for f in first['files']} == {'a.txt', 'b.txt'}
    last = call('changes', scope='turn')
    assert last['operation_id'] == 'third'
    assert [f['path'] for f in last['files']] == ['other.html']
    assert {f['path'] for f in call('outputs')['files']} == {'a.txt', 'b.txt', 'other.html'}
    assert not call('changes', scope='project')['git']
    preview = call('restore.preview', operation_id='first')
    assert not preview['partial']
    assert {x['path'] for x in preview['files'] if x['restorable']} == {'a.txt', 'b.txt', 'other.html'}
    result = call('restore.apply', preview_id=preview['preview_id'], paths=['a.txt', 'b.txt'])
    assert result['status'] == 'complete' and set(result['paths']) == {'a.txt', 'b.txt'}
    assert a.read_text() == 'personal change\n' and not b.exists()
    assert c.read_text() == 'unrelated' and (root / 'other.html').read_text() == 'four\n'
    assert d.coordinator.store.operation('first')['status'] == 'complete'
    assert call('changes', scope='turn')['undo_id'] == result['undo_id']
    assert call('restore.undo', undo_id=result['undo_id'])['status'] == 'complete'
    assert a.read_text() == 'three\n' and b.read_text() == 'two\n'


def test_drift_after_preview_and_same_bytes_replaced_are_conflicts(editing):
    d, root, call = editing, editing.root, editing.call
    target = root / 'page.txt'
    with d.turn('turn') as ops:
        assert not ops.write_file(str(target), 'agent').error
    preview = call('restore.preview', operation_id='turn')
    target.unlink()
    target.write_text('agent')
    result = call('restore.apply', preview_id=preview['preview_id'], paths=['page.txt'])
    assert result['status'] == 'conflict' and result['conflicts'] == ['page.txt']
    assert target.read_text() == 'agent'
    assert not call('restore.preview', operation_id='turn')['files'][0]['restorable']
    with d.turn('new') as ops:
        assert not ops.write_file(str(target), 'next').error
    assert not call('restore.preview', operation_id='turn')['files'][0]['restorable']
    step = call('restore.preview', operation_id='new')
    restored = call('restore.apply', preview_id=step['preview_id'], paths=['page.txt'])
    target.write_text('my new edit')
    undo = call('restore.undo', undo_id=restored['undo_id'])
    assert undo['status'] == 'conflict' and target.read_text() == 'my new edit'


def test_moves_and_deletions_restore_with_explicit_ownership_guard(editing):
    d, root, call = editing, editing.root, editing.call
    src, dst, gone = (root / n for n in ('old.txt', 'renamed.txt', 'remove.txt'))
    src.write_text('moved')
    gone.write_text('deleted')
    with d.turn('rename') as ops:
        assert not ops.move_file(str(src), str(dst)).error
        assert not ops.delete_file(str(gone)).error
    d.attach('b')
    call('restore.preview', cid='b', operation_id='rename', error='invalid')
    preview = call('restore.preview', operation_id='rename')
    files = {f['path']: f for f in preview['files']}
    assert files['renamed.txt']['old_path'] == 'old.txt' and files['renamed.txt']['status'] == 'renamed'
    assert files['remove.txt']['status'] == 'deleted'
    src.write_text('new content')
    assert call('restore.apply', preview_id=preview['preview_id'], paths=['renamed.txt'])['status'] == 'conflict'
    assert src.read_text() == 'new content' and dst.read_text() == 'moved'
    src.unlink()
    step = call('restore.preview', operation_id='rename')
    restored = call('restore.apply', preview_id=step['preview_id'], paths=['renamed.txt', 'remove.txt'])
    assert restored['status'] == 'complete'
    assert src.read_text() == 'moved' and not dst.exists() and gone.read_text() == 'deleted'
    assert call('restore.undo', undo_id=restored['undo_id'])['status'] == 'complete'
    assert dst.read_text() == 'moved' and not src.exists() and not gone.exists()


def test_no_implicit_home_no_rpc_root_switch_and_no_foreign_preview(editing, tmp_path):
    d, root = editing, editing.root
    params = {'path': 'index.txt', 'conversation_id': 'a', 'cwd': str(tmp_path)}
    response = server.handle_request({'jsonrpc': '2.0', 'id': 43, 'method': 'agrippa.workspace.read', 'params': params})
    assert response['error']['code'] == 4000
    with pytest.raises(ValueError):
        d.coordinator.open({'conversation_id': 'a', 'cwd': str(tmp_path)})
    d.session['explicit_cwd'] = False
    d.call('list', error='unavailable')
    d.session['explicit_cwd'] = True
    with d.turn('first') as ops:
        assert not ops.write_file(str(root / 'index.txt'), 'hello').error
    d.attach('b')
    preview = d.call('restore.preview', operation_id='first')
    d.call('restore.apply', cid='b', preview_id=preview['preview_id'], paths=['index.txt'], error='expired')
    with d.turn('busy', cid='b'):
        d.call('restore.apply', preview_id=preview['preview_id'], paths=['index.txt'], error='busy')
    assert (root / 'index.txt').read_text() == 'hello'


def test_only_actual_local_tool_writes_are_journaled_and_quota_is_explicit(editing, monkeypatch):
    from guardian_harness import project_history
    d, root, call = editing, editing.root, editing.call
    marker = 'non-sensitive-test-page-549127564'
    with d.turn('work') as ops:
        assert not ops.write_file(str(root / 'visible.txt'), marker).error
        assert not ops.write_file(str(root / 'ignore.key'), 'never journal this').error
        assert not ops.write_file(str(root / 'not-public.txt'), '-----BEGIN PRIVATE KEY-----').error
        (root / 'manual.txt').write_text('manual')
    report = call('changes', scope='turn')
    assert report['partial'] and [f['path'] for f in report['files']] == ['visible.txt']
    blobs = d.coordinator.store.rows('SELECT path,after_data FROM agrippa_file_edits')
    assert [b['path'] for b in blobs] == ['visible.txt'] and marker.encode() not in blobs[0]['after_data']
    used = call('history')['used_bytes']
    assert used >= len(marker)
    monkeypatch.setattr(project_history, 'MAX_BYTES', used)
    with d.turn('capacity') as ops:
        assert not ops.write_file(str(root / 'over.txt'), 'written without a snapshot').error
    over = call('changes', scope='turn')
    assert over['partial'] and not over['files'] and (root / 'over.txt').exists()
    assert call('restore.preview', operation_id='capacity')['partial']
    call('history.clear', confirm=False, error='invalid')
    assert call('history.clear', confirm=True)['used_bytes'] == 0
    assert call('restore.preview', operation_id='work')['partial']
    assert not call('outputs')['files'] and (root / 'visible.txt').read_text() == marker


def test_replay_stale_version_and_multi_file_preflight_do_not_overwrite(editing):
    d, root, call = editing, editing.root, editing.call
    names = ['first.txt', 'second.txt']
    with d.turn('initial') as ops:
        for path in names:
            assert not ops.write_file(str(root / path), path).error
    token = call('restore.preview', operation_id='initial')['preview_id']
    unexpected = call('restore.apply', preview_id=token, paths=['other.txt'])
    assert unexpected['status'] == 'conflict'
    (root / 'second.txt').write_text('someone revised it')
    result = call('restore.apply', preview_id=token, paths=names)
    assert result['status'] == 'conflict' and result['conflicts'] == ['second.txt']
    assert (root / 'first.txt').read_text() == 'first.txt'
    selected = call('restore.apply', preview_id=token, paths=['first.txt'])
    assert call('restore.apply', preview_id=token, paths=['first.txt']) == selected
    assert not (root / 'first.txt').exists()
    assert (root / 'second.txt').read_text() == 'someone revised it'
    undelete = call('restore.undo', undo_id=selected['undo_id'])
    assert undelete['status'] == 'complete'
    (root / 'first.txt').write_text('further manual edit')
    assert call('restore.undo', undo_id=selected['undo_id']) == undelete
    assert (root / 'first.txt').read_text() == 'further manual edit'


def test_human_edit_between_two_tool_writes_breaks_chain_instead_of_overwriting_it(editing):
    d, root, call = editing, editing.root, editing.call
    target = root / 'user.txt'
    with d.turn('before') as ops:
        assert not ops.write_file(str(target), 'first').error
    target.write_text('keep me')
    with d.turn('after') as ops:
        assert not ops.write_file(str(target), 'latest').error
    denied = call('restore.preview', operation_id='before')
    assert denied['partial'] and denied['files'][0]['reason'] == 'gap'
    allowed = call('restore.preview', operation_id='after')
    assert call('restore.apply', preview_id=allowed['preview_id'], paths=[target.name])['status'] == 'complete'
    assert target.read_text() == 'keep me'


def test_interruption_after_publish_reconciles_exact_staged_inode_then_undo(editing, monkeypatch):
    from guardian_harness import project_restore_files
    d, root, call = editing, editing.root, editing.call
    names = ['one.txt', 'two.txt']
    with d.turn('before') as ops:
        for name in names:
            (root / name).write_text('mine')
            assert not ops.write_file(str(root / name), 'agent').error
    preview = call('restore.preview', operation_id='before')

    class SimulatedPowerLoss(BaseException):
        pass

    publish = project_restore_files.write

    def crash(*args):
        publish(*args)
        raise SimulatedPowerLoss()

    with monkeypatch.context() as patch:
        patch.setattr(project_restore_files, 'write', crash)
        with pytest.raises(SimulatedPowerLoss):
            call('restore.apply', preview_id=preview['preview_id'], paths=names)
    assert [(root / name).read_text() for name in names] == ['mine', 'agent']
    handle = call('history')['undo_id']
    result = call('restore.undo', undo_id=handle)
    assert result['status'] == 'complete' and result['paths'] == ['one.txt']
    assert [(root / name).read_text() for name in names] == ['agent', 'agent']
    assert set(p.name for p in root.iterdir()) == set(names)


def test_preimage_corruption_fails_before_any_restore(editing):
    d, root, call = editing, editing.root, editing.call
    target = root / 'unchanged.txt'
    target.write_text('initial')
    with d.turn('turn') as ops:
        assert not ops.write_file(str(target), 'assistant').error
    preview = call('restore.preview', operation_id='turn')
    d.coordinator.store.write(lambda db: db.execute("UPDATE agrippa_file_edits SET before_data=x'00'"))
    assert call('restore.apply', preview_id=preview['preview_id'], paths=[target.name])['status'] == 'conflict'
    assert target.read_text() == 'assistant'
    assert call('restore.preview', operation_id='turn')['files'][0]['reason'] == 'expired'


def test_repeated_restore_must_use_a_fresh_preview_after_verified_undo(editing):
    d, root, call = editing, editing.root, editing.call
    page = root / 'site.html'
    with d.turn('edit') as ops:
        assert not ops.write_file(str(page), 'render me').error
    preview = call('restore.preview', operation_id='edit')
    stale = call('restore.preview', operation_id='edit')
    applied = call('restore.apply', preview_id=preview['preview_id'], paths=[page.name])
    assert call('restore.undo', undo_id=applied['undo_id'])['status'] == 'complete'
    assert call('restore.apply', preview_id=stale['preview_id'], paths=[page.name])['status'] == 'conflict'
    fresh = call('restore.preview', operation_id='edit')
    assert fresh['files'][0]['restorable'] and call('outputs')['files'][0]['available']
    assert call('restore.apply', preview_id=fresh['preview_id'], paths=[page.name])['status'] == 'complete'


def test_untracked_task_cannot_inherit_parent_file_ownership(editing, monkeypatch):
    from tools import file_tools
    d, root = editing, editing.root
    monkeypatch.setattr(file_tools, '_get_file_ops', lambda task_id: d.ops)
    target = root / 'another-task.txt'
    with d.turn('parent'):
        result = json.loads(file_tools.write_file_tool(str(target), 'child wrote this', task_id='foreign-task'))
        assert not result.get('error')
    preview = d.call('restore.preview', operation_id='parent')
    assert preview['partial'] and not preview['files']
    assert target.read_text() == 'child wrote this'


def test_history_key_and_temporary_files_do_not_enter_project_sync(desktop):
    from guardian_harness.workspace import excluded
    for name in ('workspace-history', '.agrippa-restore-' + 'a' * 32 + '-new', '.agrippa-tmp.xyz'):
        assert excluded(name)
        (desktop.root / name).write_text('fixture')
    assert not desktop.call('list')['entries']


def test_interrupted_removal_cannot_recreate_a_file_under_a_different_directory(editing, monkeypatch):
    from guardian_harness import project_restore_files
    d, root, call = editing, editing.root, editing.call
    (root / 'docs').mkdir()
    path = 'docs/page.txt'
    with d.turn('edit') as ops:
        assert not ops.write_file(str(root / path), 'assistant').error
    preview = call('restore.preview', operation_id='edit')

    class Interrupted(BaseException):
        pass

    publish = project_restore_files.write

    def crash(*args):
        publish(*args)
        raise Interrupted()

    with monkeypatch.context() as patch:
        patch.setattr(project_restore_files, 'write', crash)
        with pytest.raises(Interrupted):
            call('restore.apply', preview_id=preview['preview_id'], paths=[path])
    (root / 'docs').rename(root / 'original')
    (root / 'docs').mkdir()
    history = call('history')
    result = call('restore.undo', undo_id=history['undo_id'])
    assert result['status'] == 'conflict' and result['conflicts'] == [path]
    assert not (root / path).exists()
    assert history['recovery'] == {'status': 'applying', 'paths': [], 'pending': [], 'uncertain': [path]}


@pytest.mark.skipif(os.name == 'nt', reason='POSIX no-replace publication uses a link then unlink')
def test_interrupted_link_publication_keeps_exact_user_file_recoverable(editing, monkeypatch):
    from guardian_harness.project_restore_files import Directory
    d, root, call = editing, editing.root, editing.call
    page = root / 'page.txt'
    page.write_text('original')
    with d.turn('edit') as ops:
        assert not ops.write_file(str(page), 'assistant').error
    preview = call('restore.preview', operation_id='edit')

    class Interrupted(BaseException):
        pass

    unlink = Directory.unlink

    def crash(directory, name):
        if name.endswith('-new'):
            raise Interrupted()
        unlink(directory, name)

    with monkeypatch.context() as patch:
        patch.setattr(Directory, 'unlink', crash)
        with pytest.raises(Interrupted):
            call('restore.apply', preview_id=preview['preview_id'], paths=[page.name])
    assert page.stat().st_nlink == 2
    result = call('restore.undo', undo_id=call('history')['undo_id'])
    assert result['status'] == 'complete'
    assert page.read_text() == 'assistant' and list(root.iterdir()) == [page]

def test_twenty_files_restore_all_five_mib_and_undo(editing):
    import time
    d, root = editing, editing.root
    target = os.getenv('AGRIPPA_TEST_WORKSPACE_BENCHMARK')
    names = [f'lesson-{i:02d}.txt' for i in range(20)]

    def content(name, version):
        return (f'{name} edition {version}\n' + 'project sample\n' * 18000)[:256 * 1024]

    for name in names:
        (root / name).write_text(content(name, 1))
    with d.turn('classroom') as ops:
        for name in names:
            assert not ops.write_file(str(root / name), content(name, 2)).error
    if target:
        for i in range(1000):
            (root / f'other-{i}.txt').touch()
    runs = []
    for sample in range(31 if target else 1):
        start = time.perf_counter()
        result = d.call('search', query='lesson-17')
        search = time.perf_counter()
        assert [row['path'] for row in result['entries']] == [names[17]]
        assert d.call('read', path=names[17], limit=3)['text'].startswith('lesson-17.txt edition 2')
        read = time.perf_counter()
        preview = d.call('restore.preview', operation_id='classroom')
        ready = time.perf_counter()
        assert {row['path'] for row in preview['files'] if row['restorable']} == set(names)
        restored = d.call('restore.apply', preview_id=preview['preview_id'], paths=names)
        assert restored['status'] == 'complete'
        assert all((root / name).read_text() == content(name, 1) for name in names)
        verified = time.perf_counter()
        assert d.call('restore.undo', undo_id=restored['undo_id'])['status'] == 'complete'
        assert all((root / name).read_text() == content(name, 2) for name in names)
        undone = time.perf_counter()
        runs.append([sample]+[round(1000*(b-a), 2) for a, b in zip(
            (start, search, read, ready, verified), (search, read, ready, verified, undone))])
    if target:
        import csv
        with open(target, 'x', newline='') as stream:
            writer = csv.writer(stream)
            writer.writerow(['iteration', 'search', 'read', 'preview', 'restore_verified', 'undo_verified'])
            writer.writerows(runs)

def test_moved_result_matches_only_verified_public_copies_and_does_not_retarget_restore(editing):
    root, call = editing.root, editing.call
    content = '摄影社 · 秋季招新'
    with editing.turn('page') as ops:
        assert not ops.write_file(str(root / 'index.html'), content).error
    (root / 'index.html').rename(root / '改名.html')
    (root / 'copy.txt').write_text(content)
    (root / 'another.txt').write_text(content[::-1])
    (root / '.env').write_text(content)
    (root / '.gitignore').write_text('private.html\n')
    (root / 'private.html').write_text(content)
    if os.name != 'nt':
        (root / 'link.html').symlink_to(root / '改名.html')
    output = call('outputs')['files'][0]
    assert output['available'] is False
    matches = call('locate', operation_id=output['operation_id'], path=output['path'])
    files = {f['path']: f['version'] for f in matches['files']}
    assert set(files) == {'copy.txt', '改名.html'}
    assert call('read', path='改名.html', version=files['改名.html'])['text'] == content
    (root / '改名.html').write_text('manual')
    call('read', path='改名.html', version=files['改名.html'], error='changed')
    call('locate', operation_id='other', path=output['path'], error='expired')
    preview = call('restore.preview', operation_id='page')['files']
    assert [f['path'] for f in preview] == ['index.html']
    assert not preview[0]['restorable']

def test_compare_worktree_marks_overlap_includes_commits_and_never_merges(desktop):
    root, call = desktop.root, desktop.call
    desktop.git('init', '-q')
    (root / 'page.txt').write_text('original\n')
    desktop.git('add', '.')
    desktop.git('commit', '-qm', 'before')
    call('changes', scope='compare', error='git')
    tree = call('worktree')
    target = Path(tree['path'])
    (root / 'page.txt').write_text('original updated\n')
    (root / 'original-only.md').write_text('not part of this proposal')
    desktop.root = target
    desktop.attach('child')
    (target / 'page.txt').write_text('proposal\n')
    desktop.git('add', 'page.txt')
    desktop.git('commit', '-qm', 'proposal')
    (target / 'new.txt').write_text('not committed\n')
    (target / '.env').write_text('hidden')
    summary = call('changes', cid='child', scope='project')
    assert summary['source_branch'] == tree['source_branch']
    preview = call('changes', cid='child', scope='compare', path='page.txt')
    assert preview['base_commit'] == tree['commit']
    assert preview['source_dirty'] and preview['dirty']
    assert '-original' in preview['diff'] and '+proposal' in preview['diff']
    files = {item['path']: item for item in preview['files']}
    assert set(files) == {'new.txt', 'page.txt'}
    assert files['page.txt']['overlap'] and not files['page.txt']['uncommitted']
    assert files['new.txt']['uncommitted'] and not files['new.txt']['overlap']
    assert (root / 'page.txt').read_text() == 'original updated\n'
    assert (target / 'page.txt').read_text() == 'proposal\n'
    assert not (root / 'new.txt').exists()
    desktop.git('-C', str(root), 'switch', '-c', 'unrelated')
    call('changes', cid='child', scope='compare', error='changed')


def test_cross_session_work_notes_call_timeline_and_verified_diff(editing):
    from tools.approval_context import set_current_observability_context, reset_current_observability_context
    from tools.session_inspect_tool import _call
    from guardian_harness import work_journal
    target = editing.root / 'src.txt'
    target.write_text('user edit\n')
    with editing.turn('work-one') as ops:
        recorder = file_state.edit_recorder.get()
        args = {'path': 'src.txt', 'token': 'synthetic-secret'}
        work_journal.record(recorder, 'write', 'write_file', args)
        work_journal.record(recorder, 'waiting', 'terminal', {'command': 'echo check'})
        token = set_current_observability_context(tool_call_id='write')
        try:
            assert not ops.write_file(str(target), 'replacement\n').error
        finally:
            reset_current_observability_context(token)
        work_journal.record(recorder, 'write', 'write_file', args, '{"ok":true}', complete=True)
        note = {'stage': 'next', 'text': 'Check the generated header', 'tool_call_id': 'write'}
        assert json.loads(_call(note, write=True, task_id='a-stored'))['version'] == 2
        assert json.loads(_call(dict(note,expected_version=0), write=True,task_id='a-stored'))['error']=='conflict'
    editing.attach('b')
    with editing.turn('work-two', cid='b'):
        def read(**params):
            return json.loads(_call({'work_id':'a', **params}, task_id='b-stored'))
        assert read(view='notes')['entries'][-1]['text'] == note['text']
        result = read(view='timeline')
        assert [c['state'] for c in result['calls']] == ['returned','unknown']
        assert 'synthetic-secret' not in json.dumps(result)
        change = read(view='changes', path='src.txt')['calls'][0]
        assert change['tool_call_id']=='write' and '-user edit' in change['diff'] and '+replacement' in change['diff']
        assert read(view='call',tool_call_id='waiting')['calls'][0]['attribution']=='unknown'
        assert read(view='call',tool_call_id='missing')['missing']
        assert 'error' in read(view='notes',work_id='elsewhere')
        assert 'error' in json.loads(_call({'view':'sessions'}, task_id='another'))


def test_verified_experience_requires_evidence_is_revocable_and_scoped(editing):
    from guardian_harness import work_journal as journal
    from tools.registry import registry
    from tools import session_inspect_tool  # noqa: F401
    with editing.turn('proof'):
        r=file_state.edit_recorder.get()
        def note(call):
            return json.loads(registry.dispatch('work_note',dict(stage='verification',text='verify with status probe',
                tool_call_id=call),task_id='a-stored'))
        journal.record(r,'err','terminal',{'command':'check'},'{"exit_code":1}',complete=True)
        assert not note('err')['verified']
        assert not note('absent')['verified']
        journal.record(r,'ok','terminal',{'command':'probe'},'{"exit_code":0}',complete=True)
        assert note('ok')['verified']
        assert journal.inspect(r,{'view':'timeline'})['calls'][0]['state']=='failed'
    editing.attach('b')
    def manage(**params):
        return editing.call('experience',cid='b',session_id='a-stored',**params)
    item=manage(action='list')['items'][0]
    assert item['enabled'] and item['verified'] and item['version']==1
    assert item['operation_id']=='proof' and item['tool_call_id']=='ok'
    with editing.turn('reuse',cid='b'):
        r=file_state.edit_recorder.get()
        assert 'verify with status probe' in journal.guidance(r.history.store,r.history.project.key,r.owner)
        assert journal.inspect(r,{'view':'experience'})['items']==[item]
        journal.append_note(r,dict(stage='failed',text='status changed',experience_session_id='a-stored'))
        assert not journal.inspect(r,{'view':'experience'})['items']
        assert 'verify with status probe' not in journal.guidance(r.history.store,r.history.project.key,r.owner)
    assert not manage(action='list')['items'][0]['enabled']
    manage(action='disable',version=1,error='changed')
    assert not manage(action='edit',version=2,text='changed')['items'][0]['verified']
    assert not manage(action='delete',version=3)['items']


def test_work_proposal_is_only_a_session_draft(editing):
    from guardian_harness.work_journal import append_note
    with editing.turn('draft'):
        result=append_note(file_state.edit_recorder.get(),dict(stage='proposal',text='same file only',
            before='broken',after='fixed'))
        assert not result['verified']
    editing.attach('b')
    assert editing.call('experience',action='list')['proposal']==dict(before='broken',after='fixed',notes='same file only')
    assert 'proposal' not in editing.call('experience',action='list',cid='b')


def test_history_messages_across_compression_and_out_of_order_tools(editing):
    from guardian_harness import work_journal as j
    from tools import approval, approval_context
    db=editing.coordinator.db
    db.create_session('a-stored',source='guardian')
    db.append_message('a-stored','user',content='Inspect the release job')
    db.append_message('a-stored','assistant',content='Checking',reasoning='hidden deliberation',
                      tool_calls=[{'id':'cmd','type':'function','function':{'name':'terminal','arguments':'secret args'}}])
    db.append_message('a-stored','tool',content='raw secret',tool_call_id='cmd',tool_name='terminal')
    db.end_session('a-stored','compression')
    db.create_session('tip',source='guardian',parent_session_id='a-stored')
    db.append_message('tip','assistant',content='Later message')
    with editing.turn('journal'):
        r=file_state.edit_recorder.get()
        j.record(r,'cmd','terminal',{'command':'cat .env'})
        j.record(r,'x','read_file',{'path':'other.txt'})
        j.record(r,'x','read_file',{'path':'other.txt'},'{"error":"not found"}',complete=True)
        token=approval_context.set_current_observability_context(tool_call_id='cmd')
        try:
            decision=approval._auto_result('reviewer_unavailable','test','synthetic','a-stored')
            assert decision['decision']=='deny'
        finally:
            approval_context.reset_current_observability_context(token)
        j.record(r,'cmd','terminal',{'command':'cat .env'},'raw secret',complete=True)
    editing.attach('b')
    with editing.turn('fresh',cid='b'):
        def view(name,**kw):
            return j.inspect(file_state.edit_recorder.get(),dict(view=name,work_id='a',**kw))
        calls=view('timeline')['calls']
        assert [c['tool_call_id'] for c in calls]==['cmd','x']
        assert calls[0]['approvals']==[{'decision':'deny','reason':'reviewer_unavailable'}]
        assert calls[0]['result']=={'redacted':True}
        assert calls[1]['state']=='failed'
        page=view('messages',around_message_id=calls[0]['message_id'])
        assert page['messages'][-1]['content']=='Later message'
        assert page['messages'][0]['content']=='Inspect the release job'
        assert 'secret' not in json.dumps(page) and 'hidden deliberation' not in json.dumps(page)
        assert view('messages',around_message_id=9999)['missing']


def test_folderless_watch_recall_never_binds_project_or_other_watch(editing):
    from uuid import uuid4
    from agent.inline_tool_executors import InlineToolContext, _session_search
    from guardian_harness import work_journal as journal
    co=editing.coordinator
    watch=str(uuid4())
    def attach(cid, group):
        server._sessions[cid]={'_agrippa_conversation':cid,'session_key':cid+'-stored','cwd':str(editing.root),
                               'history_lock':threading.Lock(),'transport':current_transport()}
        co.store.write(lambda db:db.execute('INSERT INTO agrippa_conversations VALUES (?,?,?,?,?,?)',
            (cid,cid+'-stored',None,co.fingerprint,str(editing.root),cid)))
        co.open({'conversation_id':cid,'watch_id':group,'require_existing':True})
        editing.call('list',cid=cid,error='unavailable')
    attach('w1',watch)
    with editing.turn('diagnosis',cid='w1'):
        journal.append_note(file_state.edit_recorder.get(),dict(stage='finding',text='check the service status'))
    attach('w2',watch)
    with editing.turn('review',cid='w2'):
        r=file_state.edit_recorder.get()
        assert journal.inspect(r,dict(view='notes',work_id='w1'))['entries'][0]['text']=='check the service status'
        ctx=InlineToolContext(effective_task_id='w2-stored')
        assert json.loads(_session_search(None,dict(query='service'),ctx))['sessions'][0]['work_id']=='w1'
        assert 'error' in json.loads(_session_search(None,dict(profile='foreign'),ctx))
    attach('w3',str(uuid4()))
    with editing.turn('other-watch',cid='w3'):
        r=file_state.edit_recorder.get()
        with pytest.raises(ValueError):
            journal.inspect(r,dict(view='notes',work_id='w1'))
        assert not journal.inspect(r,dict(view='sessions',query='service'))['sessions']


def test_worker_interruption_and_unknown_effect_are_in_new_project_context(editing):
    from guardian_harness import work_journal as j
    with editing.turn('interrupted'):
        r=file_state.edit_recorder.get()
        j.append_note(r,dict(stage='finding',text='Status probe for this project'))
        j.record(r,'first','terminal',{'command':'probe'},'{"exit_code":1}',complete=True)
        j.append_note(r,dict(stage='failed',text='Retry only after checking the input',tool_call_id='first'))
        j.record(r,'second','patch',{'path':'src.txt'})
    editing.attach('b')
    with editing.turn('replacement',cid='b'):
        r=file_state.edit_recorder.get()
        text=j.guidance(r.history.store,r.history.project.key,r.note_id)
        assert 'Retry only after checking the input' in text and 'second' in text
        assert 'unknown_effects_verify_before_retry' in text
        assert not j.inspect(r,{'view':'experience'})['items']
        timeline=j.inspect(r,{'view':'timeline','session_id':'a-stored'})
        assert timeline['calls'][1]['attribution']=='unavailable'
        assert timeline['calls'][1]['state']=='unknown'
