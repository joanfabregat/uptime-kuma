import { z } from "zod";

/**
 * Path and query parameters of a documented route, written the zod-openapi way
 * (`requestParams: { path: z.object(...), query: z.object(...) }`)
 */
export interface RequestParams {
    path?: z.ZodObject;
    query?: z.ZodObject;
}

/**
 * The input a `resolve` function receives, the same over HTTP and MCP
 */
export interface ResolveInput {
    params: Record<string, unknown>;
    query: Record<string, unknown>;
}

/**
 * A documented route that answers with data
 */
export interface ApiOperation {
    operationId: string;
    summary?: string;
    description?: string;
    errorMessage?: string;
    requestParams?: RequestParams;
    resolve: (input: ResolveInput) => Promise<Record<string, unknown>>;
}

/**
 * An error `resolve` can throw to answer with a status other than 500, e.g. 404.
 * The message is sent to the caller, so it must not contain internal details.
 */
export class ApiError extends Error {
    status: number;

    /**
     * @param status HTTP status code
     * @param message Message sent to the caller
     */
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

/**
 * Turn the first issue of a failed parse into a one-line message, e.g. `id: Too small`
 * @param error Zod error
 * @returns Message for the caller
 */
export function formatZodError(error: z.ZodError): string {
    const issue = error.issues[0];
    const field = issue.path.join(".");
    return field ? `${field}: ${issue.message}` : issue.message;
}

/**
 * Build the input schema of an operation: the path and query parameters as one flat object.
 * The MCP tool advertises it, and its arguments are checked against it.
 * @param operation Documented operation
 * @returns Object schema, empty when the operation takes no parameters
 * @throws {Error} When a path and a query parameter share a name
 */
export function buildInputSchema(operation: ApiOperation): z.ZodObject {
    const pathShape = operation.requestParams?.path?.shape ?? {};
    const queryShape = operation.requestParams?.query?.shape ?? {};

    for (const name of Object.keys(queryShape)) {
        if (name in pathShape) {
            throw new Error(`${operation.operationId}: "${name}" is both a path and a query parameter`);
        }
    }

    return z.object({
        ...pathShape,
        ...queryShape,
    });
}

/**
 * Split validated tool arguments back into path and query parameters
 * @param operation Documented operation
 * @param input Arguments that already passed the input schema
 * @returns Input for `resolve`
 */
export function splitInput(operation: ApiOperation, input: Record<string, unknown> = {}): ResolveInput {
    const pathNames = Object.keys(operation.requestParams?.path?.shape ?? {});
    const params: Record<string, unknown> = {};
    const query: Record<string, unknown> = {};

    for (const [name, value] of Object.entries(input)) {
        if (pathNames.includes(name)) {
            params[name] = value;
        } else {
            query[name] = value;
        }
    }

    return { params, query };
}

/**
 * Validate the path and query parameters of an HTTP request
 * @param operation Documented operation
 * @param request Express request, or anything with `params` and `query`
 * @param request.params Path parameters, as strings
 * @param request.query Query parameters, as strings
 * @returns Input for `resolve`
 * @throws {ApiError} 400 when a parameter is missing or invalid
 */
export function parseRequestInput(
    operation: ApiOperation,
    request: { params?: Record<string, unknown>; query?: Record<string, unknown> }
): ResolveInput {
    const result: ResolveInput = { params: {}, query: {} };

    for (const [location, key] of [
        ["path", "params"],
        ["query", "query"],
    ] as const) {
        const schema = operation.requestParams?.[location];
        if (!schema) {
            continue;
        }

        const parsed = schema.safeParse(request[key] ?? {});
        if (!parsed.success) {
            throw new ApiError(400, formatZodError(parsed.error));
        }
        result[key] = parsed.data;
    }

    return result;
}
