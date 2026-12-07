import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(resolve(repo, 'src/main.tsx'), 'utf8');

function method(name) {
  const pattern = new RegExp('^  (?:private )?(?:async )?' + name + '(?:<[^\\n]+>)?\\(', 'm');
  const start = source.search(pattern);
  assert.ok(start >= 0, `production method ${name} exists`);
  const closing = /^  }\r?$/m.exec(source.slice(start));
  const end = closing ? start + closing.index + closing[0].length : -1;
  assert.ok(end > start, `production method ${name} ends`);
  return source.slice(start, end);
}

const code = stripTypeScriptTypes(
  `class Subject {
    markdownMutationQueue = Promise.resolve();
    pendingLinkedNoteRenames = 0;
    ${method('enqueueMarkdownMutation')}
    ${method('syncLinkedNotePathOnRename')}
  }`,
  { mode: 'strip' },
);

class TFile {
  constructor(path) {
    this.path = path;
    this.extension = path.split('.').at(-1) ?? '';
  }
}

const dependencies = {
  TFile,
  getTaskRecords: (state) => [
    ...state.canvasCards.map((task) => ({ task })),
    ...state.todo.map((task) => ({ task })),
    ...state.inbox.map((task) => ({ task })),
    ...state.cache.map((task) => ({ task })),
    ...state.storeColumns.flatMap((column) => column.tasks.map((task) => ({ task }))),
  ],
};

const Subject = Function(...Object.keys(dependencies), `${code}; return Subject;`)(
  ...Object.values(dependencies),
);

function createFixture({
  taskPath = '00_Inbox/待办/缓存工作台/待办列表/跟进关联笔记.md',
  taskId = 'task-linked-1',
  linkedNotePath = '30_项目/原笔记.md',
  readOnlyConflict = false,
  archived = false,
  frontmatterLinkedNotePath = linkedNotePath,
} = {}) {
  const files = new Map();
  const taskFile = new TFile(taskPath);
  const frontmatter = {
    fourLayerTodo: true,
    id: taskId,
    priority: 'P3',
    customTag: 'keep-me',
    linkedNotePath: frontmatterLinkedNotePath,
  };
  const body = '正文与 [[30_项目/原笔记|关联笔记]] 保持不变。';
  files.set(taskPath, { file: taskFile, frontmatter, body });

  const processCalls = [];
  let enqueueCalls = 0;
  let refreshCalls = 0;

  const subject = new Subject();
  const enqueue = subject.enqueueMarkdownMutation.bind(subject);
  Object.assign(subject, {
    app: {
      vault: {
        getAbstractFileByPath: (path) => files.get(path)?.file ?? null,
      },
      fileManager: {
        processFrontMatter: async (file, updater) => {
          processCalls.push(file.path);
          const entry = files.get(file.path);
          updater(entry.frontmatter);
        },
      },
    },
    workspaceState: {
      canvasCards: [],
      todo: [
        {
          id: taskId,
          title: '跟进关联笔记',
          detail: body,
          source: '笔记',
          priority: 'P3',
          linkedNotePath,
          readOnlyConflict,
        },
      ],
      inbox: [],
      cache: [],
      storeColumns: [],
    },
    taskPaths: new Map([[taskId, taskPath]]),
    isArchivedMarkdownPath: (path) => archived || path.startsWith('00_Inbox/待办/归档/'),
    enqueueMarkdownMutation: (fn) => {
      enqueueCalls += 1;
      return enqueue(fn);
    },
    refreshFileIndex: async () => {
      refreshCalls += 1;
      subject.workspaceState.todo[0].linkedNotePath = frontmatter.linkedNotePath;
    },
  });

  return {
    subject,
    entry: files.get(taskPath),
    stats: () => ({ processCalls, enqueueCalls, refreshCalls }),
  };
}

test('renaming a linked external note updates frontmatter linkedNotePath without touching body or custom YAML', async () => {
  const { subject, entry, stats } = createFixture();
  await subject.syncLinkedNotePathOnRename('30_项目/原笔记.md', '30_项目/新目录/新笔记.md');

  assert.equal(entry.frontmatter.linkedNotePath, '30_项目/新目录/新笔记.md');
  assert.equal(entry.frontmatter.customTag, 'keep-me');
  assert.equal(entry.body, '正文与 [[30_项目/原笔记|关联笔记]] 保持不变。');
  assert.deepEqual(stats(), {
    processCalls: ['00_Inbox/待办/缓存工作台/待办列表/跟进关联笔记.md'],
    enqueueCalls: 1,
    refreshCalls: 1,
  });
});

test('renaming an unrelated note hits zero-I/O fast path', async () => {
  const { subject, entry, stats } = createFixture();
  await subject.syncLinkedNotePathOnRename('10_主知识库/无关笔记.md', '10_主知识库/无关笔记2.md');

  assert.equal(entry.frontmatter.linkedNotePath, '30_项目/原笔记.md');
  assert.deepEqual(stats(), {
    processCalls: [],
    enqueueCalls: 0,
    refreshCalls: 0,
  });
});

test('consecutive renames keep the final path when the first rename is still queued', async () => {
  const { subject, entry, stats } = createFixture();
  const intermediate = '30_项目/新笔记.md';
  const finalPath = '30_项目/新目录/新笔记.md';

  await Promise.all([
    subject.syncLinkedNotePathOnRename('30_项目/原笔记.md', intermediate),
    subject.syncLinkedNotePathOnRename(intermediate, finalPath),
  ]);

  assert.equal(entry.frontmatter.linkedNotePath, finalPath);
  assert.equal(stats().refreshCalls, 2);
});

test('read-only conflict tasks and archived tasks are never modified on rename', async () => {
  const conflict = createFixture({ readOnlyConflict: true });
  await conflict.subject.syncLinkedNotePathOnRename('30_项目/原笔记.md', '30_项目/新笔记.md');
  assert.equal(conflict.entry.frontmatter.linkedNotePath, '30_项目/原笔记.md');
  assert.deepEqual(conflict.stats(), {
    processCalls: [],
    enqueueCalls: 0,
    refreshCalls: 0,
  });

  const archived = createFixture({
    taskPath: '00_Inbox/待办/归档/2026-12-07/已归档.md',
    archived: true,
  });
  await archived.subject.syncLinkedNotePathOnRename('30_项目/原笔记.md', '30_项目/新笔记.md');
  assert.equal(archived.entry.frontmatter.linkedNotePath, '30_项目/原笔记.md');
  assert.deepEqual(archived.stats(), {
    processCalls: [],
    enqueueCalls: 1,
    refreshCalls: 0,
  });
});

test('processFrontMatter does not overwrite linkedNotePath if disk frontmatter already changed', async () => {
  const { subject, entry, stats } = createFixture({
    linkedNotePath: '30_项目/原笔记.md',
    frontmatterLinkedNotePath: '30_项目/已被改成其他路径.md',
  });
  await subject.syncLinkedNotePathOnRename('30_项目/原笔记.md', '30_项目/新笔记.md');

  assert.equal(entry.frontmatter.linkedNotePath, '30_项目/已被改成其他路径.md');
  assert.deepEqual(stats(), {
    processCalls: ['00_Inbox/待办/缓存工作台/待办列表/跟进关联笔记.md'],
    enqueueCalls: 1,
    refreshCalls: 0,
  });
});
