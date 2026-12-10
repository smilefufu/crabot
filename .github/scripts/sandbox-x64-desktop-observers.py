"""Prior qualified native observers, with an explicit x86-64 Chromium witness."""
def start_test_page(domain_pid, owner):
    namespace = Path('/proc', str(domain_pid), 'ns/net')
    assert namespace.stat().st_ino != Path('/proc/self/ns/net').stat().st_ino
    group = pwd.getpwnam(owner.name)
    assert group.pw_uid == owner.uid
    with namespace.open('rb') as handle:
        fd = handle.fileno()
        return subprocess.Popen([
            '/usr/bin/nsenter', '--net=/proc/self/fd/' + str(fd), '--',
            '/usr/bin/setpriv', '--reuid=' + str(owner.uid), '--regid=' + str(group.pw_gid),
            '--clear-groups', '--no-new-privs', '--inh-caps=-all', '--',
            '/usr/bin/python3', '-I', '-B', '-u', '-c', handler_source(),
        ], pass_fds=(fd,), cwd='/', env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'},
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)


def fixture_output(process, timeout):
    assert select.select([process.stdout], [], [], timeout)[0], 'Local page helper did not reply'
    line = process.stdout.readline(256).decode().strip()
    assert line, 'Local page helper stopped without a receipt'
    return line


def generation(path):
    fields = (path / 'stat').read_text().rsplit(')', 1)[1].split()
    return fields[0], int(fields[1]), int(fields[19])


def packaged_chromium(domain_pid):
    runtime = Path('/proc', str(domain_pid), 'root/opt/crabot-runtime')
    directory = json.loads((runtime / 'scrapling-runtime.json').read_text())['directory']
    assert re.fullmatch(r'\.scrapling-runtime-[a-zA-Z0-9_-]+', directory)
    browser = Path(json.loads((runtime / directory / 'ready.json').read_text())['browser'])
    assert not browser.is_absolute() and not ({'.', '..'} & set(browser.parts))
    if browser == Path("chromium-launcher"):
        launcher = (runtime / directory / browser).read_text()
        pattern = 'exec "[$]runtime/(browsers/chromium-[0-9]+/chrome-linux64/chrome)" "[$]@"'
        matches = [match for line in launcher.splitlines() if (match := re.fullmatch(pattern,line))]
        assert len(launcher) < 512 and len(matches) == 1
        browser = Path(matches[0][1])
    with (runtime / directory / browser).open('rb') as stream:
        assert stream.read(4) == bytes.fromhex('7f454c46')
        stream.seek(18)
        assert int.from_bytes(stream.read(2), 'little') == 62
    binary = (runtime / directory / browser).stat()
    name = '/opt/crabot-runtime/' + directory + '/' + str(browser)
    assert binary.st_mode & 0o111
    binary_sha = digest(runtime / directory / browser)
    print('CQ_P102_PACKAGED_CHROMIUM', Path(name).name, binary.st_size, binary_sha, flush=True)
    return name, (binary.st_dev, binary.st_ino), binary.st_size, binary_sha, {}


def capture_chromium(domain_pid, group, owner, other_owner, samples, package):
    outer = Path('/proc', str(domain_pid))
    outer_ns = {kind: (outer / 'ns' / kind).stat().st_ino for kind in ('pid', 'user', 'net', 'mnt')}
    group_path = '0::' + str(group).removeprefix('/sys/fs/cgroup')
    blocked_flags = {b'--no-sandbox', b'--disable-namespace-sandbox', b'--disable-seccomp-filter-sandbox'}
    expected_name, expected_binary, expected_size, expected_sha, compared = package
    active = []
    observed = []
    skipped = {}
    for pid in (group / 'cgroup.procs').read_text().split():
        process = Path('/proc', pid)
        try:
            step='identity'
            state, parent, start = generation(process)
            if state in ('Z', 'X'):
                continue
            executable = os.readlink(process / 'exe')
            binary = (process / 'exe').stat()
            identity = (binary.st_dev, binary.st_ino)
            same_binary = identity == expected_binary
            if not same_binary and Path(executable).name == Path(expected_name).name and len(compared) < 8:
                key = (binary.st_dev, binary.st_ino, binary.st_size, binary.st_mtime_ns)
                if key not in compared:
                    actual_sha = digest(process / 'exe') if binary.st_size == expected_size else None
                    compared[key] = actual_sha == expected_sha
                    print('CQ_P102_RUNNING_CHROMIUM', binary.st_size, actual_sha, compared[key], flush=True)
                same_binary = compared[key]
            observed.append((int(pid), Path(executable).name[:48], same_binary))
            if not same_binary:
                continue
            step='command'
            with (process / 'cmdline').open('rb') as command:
                raw = command.read(32769)
            if not raw or len(raw) > 32768:
                skipped[pid] = ['argv_bytes',len(raw)]
                continue
            argv = raw.split(b'\0')
            title = argv[0]
            arguments = [arg for arg in argv[1:] if arg]
            partial_title = False
            title_program = next((os.fsencode(candidate) for candidate in (expected_name, executable, Path(expected_name).name)
                                  if title.startswith(os.fsencode(candidate) + b' ')), None)
            if title_program:
                title_suffix = title[len(title_program) + 1:]
                for item in re.finditer(rb'[^ \t\r\n\v\f]+', title_suffix):
                    if item.end() == len(title_suffix):
                        if b'--type=renderer'.startswith(item.group()) or item.group().startswith(b'--type='):
                            partial_title = True
                        if item.group() in blocked_flags:
                            arguments.append(item.group())
                    else:
                        arguments.append(item.group())
            types = [arg.split(b'=', 1)[1] for arg in arguments if arg.startswith(b'--type=')]
            flags = {arg.split(b'=', 1)[0] for arg in arguments}
            if types == [b'renderer'] and not partial_title:
                role = 'renderer'
            elif not types and not partial_title and {b'--user-data-dir', b'--remote-debugging-pipe'} <= flags:
                role = 'browser'
            elif partial_title:
                role = 'title_pending'
            else:
                role = 'helper'
            parsed = dict(line.split(':', 1) for line in (process / 'status').read_text().splitlines() if ':' in line)
            namespaces={}
            for kind in outer_ns:
                step='namespace_'+kind
                namespaces[kind]=(process/'ns'/kind).stat().st_ino
            step='kernel_fields'
            step='apparmor'
            profile=(process/'attr/current').read_text().strip()
            step='cgroup_membership'
            membership=(process/'cgroup').read_text().strip()
            step='workspace'
            try:
                mount_ok = not (process / 'root/home' / other_owner).exists() and not (process / 'root/var/run/docker.sock').exists()
            except OSError as error:
                skipped[pid]=['workspace',type(error).__name__,error.errno]
                mount_ok=None
            step='kernel_fields'
            fact = {
                'pid': int(pid), 'start': start, 'parent': parent, 'role': role,
                'binary': [binary.st_dev, binary.st_ino], 'namespaces': namespaces,
                'uid': int(parsed['Uid'].split()[0]), 'cap_effective': int(parsed['CapEff'], 16),
                'cap_permitted': int(parsed['CapPrm'], 16), 'no_new_privileges': int(parsed['NoNewPrivs']),
                'seccomp': int(parsed['Seccomp']), 'filters': int(parsed['Seccomp_filters']),
                'apparmor': profile,
                'downgrade_flag': bool(blocked_flags & flags),
                'type': types[0].decode('ascii', 'replace') if len(types) == 1 and types[0] in (
                    b'renderer', b'zygote', b'gpu-process', b'utility',
                ) else 'other',
                'title_form': bool(title_program),
                'workspace_boundary': mount_ok,
                'same_work_boundary': membership == group_path,
            }
            if generation(process)[1:] != (parent, start):
                skipped[pid]=['generation_changed']
                continue
            active.append(fact)
        except (OSError,KeyError) as error:
            skipped[pid]=[step,type(error).__name__,getattr(error,'errno',None)]
            continue
    samples['process_identity'] = observed
    if skipped: samples['why_missing']=skipped
    if active:
        samples['latest'] = active
        samples.setdefault('first', active)
        if any(item['role'] in ('renderer', 'title_pending') or item['filters'] > 1 for item in active):
            samples.setdefault('first_renderer_candidate', active)
            samples['latest_renderer_candidate'] = active
    browsers = [item for item in active if item['role'] == 'browser']
    renderers = [item for item in active if item['role'] == 'renderer']
    if len(browsers) != 1 or not renderers:
        return None
    browser = browsers[0]
    stable = [browser, *renderers]
    if not all(item['uid'] == owner.uid and item['cap_effective'] == item['cap_permitted'] == 0
               and item['no_new_privileges'] == 1 and item['seccomp'] == 2 and item['same_work_boundary']
               and item['apparmor'] == 'crabot-sandbox-v1 (enforce)' and not item['downgrade_flag']
               and item['workspace_boundary'] is not False for item in stable):
        return None
    if browser['namespaces'] != outer_ns or browser['workspace_boundary'] is not True:
        return None
    if not all(item['filters'] > browser['filters']
               and all(item['namespaces'][kind] != outer_ns[kind] for kind in ('net', 'pid', 'user'))
               for item in renderers):
        return None
    parents = {item['pid']: item for item in active}
    for renderer in renderers:
        ancestor = renderer
        seen = set()
        while ancestor['pid'] != browser['pid']:
            if ancestor['pid'] in seen or ancestor['parent'] not in parents:
                return None
            seen.add(ancestor['pid'])
            parent = parents[ancestor['parent']]
            if parent['start'] > ancestor['start']:
                return None
            ancestor = parent
    return browser, renderers
