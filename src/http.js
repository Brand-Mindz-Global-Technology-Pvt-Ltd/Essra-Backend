import { z } from "zod";
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}
export const fail = (status, code, message) => {
  throw new ApiError(status, code, message);
};
export const text = (max = 200) => z.string().trim().min(1).max(max);
export function parse(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new ApiError(
      422,
      "VALIDATION_ERROR",
      "Please check the submitted fields.",
      result.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    );
  return result.data;
}
export function ok(res, data, status = 200) {
  return res.status(status).json({ data });
}
export function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);
  let status = error.status || 500,
    code = error.code || "INTERNAL_ERROR",
    message = error.message;
  if (error.code === "ER_DUP_ENTRY") {
    status = 409;
    code = "CONFLICT";
    message = "That record already exists.";
  }
  if (
    error.code === "ER_NO_REFERENCED_ROW_2" ||
    error.code === "ER_ROW_IS_REFERENCED_2"
  ) {
    status = 409;
    code = "RELATION_CONFLICT";
    message = "This change conflicts with a related record.";
  }
  if (error.type === "entity.parse.failed") {
    status = 400;
    code = "INVALID_JSON";
    message = "Request body must contain valid JSON.";
  }
  if (error.type === "entity.too.large") {
    status = 413;
    code = "BODY_TOO_LARGE";
    message = "Request body is too large.";
  }
  if (status >= 500 && !(error instanceof ApiError)) {
    console.error(
      JSON.stringify({
        level: "error",
        requestId: req.id,
        code: error.code || "INTERNAL_ERROR",
      }),
    );
    code = "INTERNAL_ERROR";
    message = "An unexpected error occurred.";
  }
  res.status(status).json({
    error: {
      code,
      message,
      ...(error.details && status < 500 ? { details: error.details } : {}),
      requestId: req.id,
    },
  });
}
