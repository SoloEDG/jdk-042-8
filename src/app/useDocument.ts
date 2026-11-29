import { useEffect, useState } from 'react';
import { createDocument } from '../shared/defaults';
import { validateDocument } from '../shared/validate';
import { buildCommands } from '../features/robust/lib/timing';
import type { ShowDocument } from '../shared/types';

const KEY = 'fold-xh001-v2';

function ensureCommands(document: ShowDocument): ShowDocument {
  // 兼容旧档/空计划：若缺少固定启动计划，则按当前规则生成原始计划，验证状态保持未确认。
  if (Array.isArray(document.plan.commands) && document.plan.commands.length) return document;
  return { ...document, plan: { ...document.plan, commands: buildCommands(document) } };
}

function load(): { document: ShowDocument; notice: string } {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { document: ensureCommands(createDocument()), notice: '' };
    return { document: ensureCommands(validateDocument(JSON.parse(raw))), notice: '' };
  } catch {
    return { document: ensureCommands(createDocument()), notice: '本地演出未能读取，已打开示例。可导入演出文件继续。' };
  }
}
export function useDocument() {
  const [initial] = useState(load);
  const [document, setDocument] = useState(initial.document);
  const [notice, setNotice] = useState(initial.notice);
  useEffect(() => {
    try { localStorage.setItem(KEY, JSON.stringify(document)); }
    catch { setNotice('本地空间不足。请下载演出文件保存本次修改。'); }
  }, [document]);
  return { document, setDocument, notice, setNotice };
}
