const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export function validateSessionId(sessionId: string): string {
  const clean = sessionId.trim();
  if (!clean) {
    throw new Error('sessionId 不能为空');
  }
  if (!SESSION_ID_PATTERN.test(clean)) {
    throw new Error(`非法 sessionId "${sessionId}"，仅允许 1-64 位字母、数字、下划线或连字符`);
  }
  return clean;
}

export function validateUserId(userId: string): string {
  const clean = userId.trim();
  if (!clean) {
    throw new Error('userId 不能为空');
  }
  return clean;
}

/** 规范化预留的项目路径作用域：统一分隔符并去除尾部斜杠；空串转为 undefined */
export function normalizeProjectPath(projectPath?: string | null): string | undefined {
  if (projectPath === undefined || projectPath === null) {
    return undefined;
  }
  const normalized = projectPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized ? normalized : undefined;
}
