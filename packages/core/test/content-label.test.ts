import { contentLabellingEnabled, contentProvenance } from '@cpmo/protocol';
    expect(readLabelledRecording(file, 'user', 'u1', 's1', true)).toEqual(original);
    const ai = readLabelledRecording(file, 'assistant', 'a1', 's1', true);
  it('不写标识的发行版：AI 文件原样回字节（不补 aigl），落盘文件同样不动', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmo-label-off-')); roots.push(root);
    const file = path.join(root, 'old.wav');
    const original = pcm16WavBytes(new Uint8Array(320), 16000);
    fs.writeFileSync(file, original);
    // 关的是「写不写标识」，不是「走不走字节通路」：字节照样读出来，逐字节等于原文件
    expect(readLabelledRecording(file, 'assistant', 'a1', 's1', false)).toEqual(original);
    expect(readLabelledRecording(file, 'user', 'u1', 's1', false)).toEqual(original);
    expect(fs.readFileSync(file)).toEqual(original);
  });

  it('缺省跟随发行口径（不是用户开关：调用方不传就按本棵树的发行版走）', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmo-label-default-')); roots.push(root);
    const file = path.join(root, 'old.wav');
    const original = pcm16WavBytes(new Uint8Array(320), 16000);
    fs.writeFileSync(file, original);
    const bytes = readLabelledRecording(file, 'assistant', 'a1', 's1');
    expect(bytes).toEqual(readLabelledRecording(file, 'assistant', 'a1', 's1', contentLabellingEnabled()));
    expect(chunks(bytes).some((entry) => entry.type === 'aigl')).toBe(contentLabellingEnabled());
  });

