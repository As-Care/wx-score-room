export class AppError extends Error {
  status: number;
  code: number;

  constructor(code: number, message: string, status?: number) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status ?? (code === 401 ? 401 : code === 403 ? 403 : 200);
  }
}

export const jsonOk = <T>(data: T, cacheControl = 'no-store, no-cache, must-revalidate'): Response => {
  return new Response(
    JSON.stringify({ code: 0, message: 'success', data }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': cacheControl
      }
    }
  );
};

export const jsonErr = (code: number, message: string, httpStatus?: number): Response => {
  const isBanned = Boolean(message && message.includes('封禁'));
  const resolvedStatus = httpStatus ?? (isBanned ? 403 : code === 401 ? 401 : 200);
  const resolvedCode = isBanned ? 403 : code;
  return new Response(
    JSON.stringify({ code: resolvedCode, message, data: null }),
    {
      status: resolvedStatus,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate'
      }
    }
  );
};

export const handleRouteError = (err: unknown, fallbackMessage = '操作失败'): Response => {
  if (err instanceof AppError) {
    return jsonErr(err.code, err.message, err.status);
  }
  const message = err instanceof Error ? err.message : fallbackMessage;
  console.error('[API Error]', err);
  return jsonErr(500, message || fallbackMessage);
};
