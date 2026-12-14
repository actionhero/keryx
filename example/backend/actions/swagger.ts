import { Action, api, config, HTTP_METHOD, zodToOpenApiSchema } from "keryx";
import pkg from "../package.json";

// Public shape of the OpenAPI doc this action emits. Kept local because
// the only consumer is `ActionResponse<Swagger>` in tests — defining
// these inline keeps the action self-contained.
type JsonSchema = {
  type?: string;
  $ref?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: unknown;
  [key: string]: unknown;
};

type SwaggerOperation = {
  operationId: string;
  summary: string;
  description?: string;
  parameters?: Array<{
    name: string;
    in: string;
    required?: boolean;
    schema: JsonSchema;
    description?: string;
  }>;
  requestBody?: {
    required: boolean;
    content: Record<string, { schema: JsonSchema }>;
  };
  responses: Record<
    string,
    {
      description: string;
      content: Record<string, { schema: JsonSchema }>;
    }
  >;
  tags: string[];
};

type SwaggerDocument = {
  openapi: string;
  info: {
    title: string;
    version: string;
    license: { name: string };
    description: string;
  };
  servers: Array<{ url: string; description: string }>;
  paths: Record<string, Record<string, SwaggerOperation | undefined>>;
  components: {
    schemas: Record<string, JsonSchema>;
    securitySchemes?: Record<
      string,
      {
        type: string;
        in?: string;
        name?: string;
        description?: string;
      }
    >;
  };
  security: Array<Record<string, string[]>>;
};

// OpenAPI 3.1 schema objects are JSON Schema 2020-12, which is what both the Zod input
// schemas (`z.toJSONSchema()`) and the generated response schemas use (`const`,
// `{ type: "null" }`). OpenAPI 3.0 allows neither.
const SWAGGER_VERSION = "3.1.0";

/** Name of the shared error schema in `components.schemas`. */
const ERROR_SCHEMA_NAME = "ErrorResponse";

// The body of every error response, as built by `buildErrorPayload()` in `util/webResponse.ts`.
const errorSchema = {
  type: "object",
  description: "The body of an error response",
  properties: {
    error: {
      type: "object",
      properties: {
        message: { type: "string", description: "What went wrong" },
        type: {
          type: "string",
          description:
            "The error's ErrorType, e.g. CONNECTION_ACTION_PARAM_REQUIRED",
        },
        timestamp: {
          type: "integer",
          format: "int64",
          description:
            "When the error happened, in milliseconds since the Unix epoch",
        },
        key: {
          type: "string",
          description: "The param that failed validation, for param errors",
        },
        value: {
          description: "The value of that param, for param errors",
        },
        details: {
          type: "object",
          additionalProperties: true,
          description:
            "Extra detail about the error. Validation errors list every invalid field in `issues`",
        },
        stack: {
          type: "string",
          description: "Stack trace, when `includeStackInErrors` is on",
        },
      },
      required: ["message", "type", "timestamp"],
    },
  },
  required: ["error"],
};

const errorResponseSchema = {
  $ref: `#/components/schemas/${ERROR_SCHEMA_NAME}`,
};

const swaggerResponses = {
  "200": {
    description: "successful operation",
    content: {
      "application/json": {
        schema: {},
      },
    },
  },
  "400": {
    description: "Invalid input",
    content: {
      "application/json": {
        schema: errorResponseSchema,
      },
    },
  },
  "404": {
    description: "Not Found",
    content: {
      "application/json": {
        schema: errorResponseSchema,
      },
    },
  },
  "422": {
    description: "Missing or invalid params",
    content: {
      "application/json": {
        schema: errorResponseSchema,
      },
    },
  },
  "500": {
    description: "Server error",
    content: {
      "application/json": {
        schema: errorResponseSchema,
      },
    },
  },
};

export class Swagger implements Action {
  name = "swagger";
  description =
    "Returns the full API documentation as an OpenAPI 3.1.0 JSON document. Includes all available endpoints with their routes, methods, request schemas, response schemas, and parameter descriptions. Does not require authentication.";
  web = { route: "/swagger", method: HTTP_METHOD.GET };

  async run(): Promise<SwaggerDocument> {
    const paths: Record<string, Record<string, unknown>> = {};
    const components: {
      schemas: Record<string, unknown>;
      securitySchemes?: Record<string, unknown>;
    } = {
      schemas: { [ERROR_SCHEMA_NAME]: errorSchema },
      securitySchemes: {
        sessionCookie: {
          type: "apiKey",
          in: "cookie",
          name: config.session.cookieName,
          description: "Session cookie set by session:create",
        },
      },
    };

    for (const action of api.actions.actions) {
      if (!action.web?.route || !action.web?.method) continue;
      // Skip RegExp routes for swagger documentation
      if (typeof action.web.route !== "string") continue;
      // Convert :param format to OpenAPI {param} format
      const path = action.web.route.replace(
        /:\w+/g,
        (match: string) => `{${match.slice(1)}}`,
      );
      const method = action.web.method.toLowerCase();
      const tag = action.name.split(":")[0];
      const operationId = action.name;
      const summary = action.name;
      const description = action.description;

      // Extract path parameters from the original route
      const parameters: Array<Record<string, unknown>> = [];
      const pathParamMatches = action.web.route.match(/:\w+/g) || [];
      const pathParamNames = new Set<string>();

      // Convert the Zod inputs once. Recursive inputs produce `$defs`, which are
      // hoisted into `components.schemas` so their `$ref`s resolve in the document.
      const requestSchemaName = `${action.name.replace(/:/g, "_")}_Request`;
      let inputSchema: Record<string, unknown> | undefined;
      let zodProperties: Record<string, Record<string, unknown>> = {};
      const zodDescriptions: Record<string, string> = {};
      if (action.inputs && typeof action.inputs.parse === "function") {
        const converted = zodToOpenApiSchema(action.inputs, requestSchemaName);
        inputSchema = converted.schema;
        Object.assign(components.schemas, converted.components);
        zodProperties =
          (inputSchema.properties as Record<string, Record<string, unknown>>) ??
          {};
        for (const [name, propSchema] of Object.entries(zodProperties)) {
          if (typeof propSchema.description === "string") {
            zodDescriptions[name] = propSchema.description;
          }
        }
      }

      for (const paramMatch of pathParamMatches) {
        const paramName = paramMatch.slice(1); // Remove the colon
        pathParamNames.add(paramName);
        parameters.push({
          name: paramName,
          in: "path",
          required: true,
          schema: { type: "string" },
          description:
            zodDescriptions[paramName] ?? `The ${paramName} parameter`,
        });
      }

      // For GET/HEAD, convert remaining Zod inputs into query parameters
      if (
        (method === "get" || method === "head") &&
        Object.keys(zodProperties).length > 0
      ) {
        const requiredFields = new Set<string>(
          (inputSchema?.required as string[] | undefined) ?? [],
        );
        for (const [name, propSchema] of Object.entries(zodProperties)) {
          if (pathParamNames.has(name)) continue; // already a path param
          parameters.push({
            name,
            in: "query",
            required: requiredFields.has(name),
            schema: propSchema,
            ...(typeof propSchema.description === "string"
              ? { description: propSchema.description }
              : {}),
          });
        }
      }

      // Build requestBody if Zod inputs exist and method supports body
      let requestBody: Record<string, unknown> | undefined = undefined;
      if (inputSchema && method !== "get" && method !== "head") {
        components.schemas[requestSchemaName] = inputSchema;
        requestBody = {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: `#/components/schemas/${requestSchemaName}` },
            },
          },
        };
      }

      // Build responses - use generated schema if available
      const responses: Record<string, unknown> = JSON.parse(
        JSON.stringify(swaggerResponses),
      );
      const responseSchema = api.swagger?.responseSchemas[action.name];
      if (responseSchema) {
        const schemaName = `${action.name.replace(/:/g, "_")}_Response`;
        components.schemas[schemaName] = responseSchema;
        responses["200"] = {
          description: "successful operation",
          content: {
            "application/json": {
              schema: { $ref: `#/components/schemas/${schemaName}` },
            },
          },
        };
      }

      // Add path/method
      if (!paths[path]) paths[path] = {};
      paths[path][method] = {
        operationId,
        summary,
        ...(description ? { description } : {}),
        ...(parameters.length > 0 ? { parameters } : {}),
        ...(requestBody ? { requestBody } : {}),
        responses,
        tags: [tag],
      };
    }

    const document = {
      openapi: SWAGGER_VERSION,
      info: {
        version: pkg.version,
        title: pkg.name,
        license: { name: pkg.license },
        description: pkg.description,
      },
      servers: [
        {
          url: config.server.web.applicationUrl + config.server.web.apiRoute,
          description: pkg.description,
        },
      ],
      paths,
      components,
      security: [{ sessionCookie: [] }],
    };
    return document as unknown as SwaggerDocument;
  }
}
