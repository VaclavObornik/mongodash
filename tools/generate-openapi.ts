import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { apiRoutes, cronTaskSchema, errorSchema, Field, reactiveTaskSchema, Route, Schema } from '../src/task-management/apiDefinition';

type Json = Record<string, unknown>;

const rootDir = path.resolve(__dirname, '..');
const outputFile = 'dist/openapi.json';

const description = `The HTTP API of the mongodash dashboard. \`serveDashboard\` answers it.

**The API has no login of its own.** Anyone who can reach it can read your tasks and run them again. Always put it behind the login check of your application.

All paths start with the path where your application mounts \`serveDashboard\`, for example \`/dashboard\`.

The two POST requests need the header \`Content-Type: application/json\`. A browser can send them from a page on another site only if your application allows exactly the origin of that page with CORS. \`*\` is not enough. HEAD works like GET, but the answer has no body.`;

const components: Record<string, Schema> = { ReactiveTask: reactiveTaskSchema, CronTask: cronTaskSchema, Error: errorSchema };

const joinText = (...parts: (string | undefined | false)[]): string => parts.filter(Boolean).join(' ');

const describeValues = (values: Readonly<Record<string, string>>): string =>
    Object.entries(values)
        .map(([value, meaning]) => `- \`${value}\`: ${meaning}`)
        .join('\n');

function toJsonSchema(schema: Schema, isComponent = false): Json {
    const component = Object.keys(components).find((name) => components[name] === schema);
    if (component && !isComponent) return { $ref: `#/components/schemas/${component}` };

    const type = (name: string) => (schema.nullable ? [name, 'null'] : name);
    const text = schema.description && { description: schema.description };
    switch (schema.type) {
        case 'any':
            return { ...text };
        case 'date':
            return { type: type('string'), format: 'date-time', ...text };
        case 'string':
            if (!schema.values) return { type: type('string'), ...text };
            return {
                type: type('string'),
                enum: [...Object.keys(schema.values), ...(schema.nullable ? [null] : [])],
                description: [schema.description, describeValues(schema.values)].filter(Boolean).join('\n\n'),
            };
        case 'array':
            return { type: type('array'), items: toJsonSchema(schema.items), ...text };
        case 'object': {
            const properties = Object.entries(schema.properties);
            return {
                type: type('object'),
                ...text,
                required: properties.filter(([, property]) => !property.optional).map(([name]) => name),
                properties: Object.fromEntries(properties.map(([name, property]) => [name, toJsonSchema(property)])),
            };
        }
        default:
            return { type: type(schema.type), ...text };
    }
}

function describeField(field: Field, { unknownValues }: Route): string {
    if (field.type !== 'text' || !field.values) return field.description;
    const rule = unknownValues === 'ignored' ? 'Any other value selects nothing.' : 'Any other value is an error.';
    return `${field.description} ${rule}\n\n${describeValues(field.values)}`;
}

function toParameter(name: string, field: Field, route: Route): Json {
    const parameter = { name, in: 'query', required: false, description: describeField(field, route) };
    if (field.type === 'flag') return { ...parameter, schema: { type: 'boolean' } };
    if (field.type === 'integer') {
        const { minimum, maximum, default: defaultValue } = field;
        return { ...parameter, schema: { type: 'integer', minimum, ...(maximum && { maximum }), default: defaultValue } };
    }
    const isClosed = field.values && route.unknownValues !== 'ignored';
    const item = { type: 'string', ...(isClosed && { enum: Object.keys(field.values!) }) };
    if (!field.list) return { ...parameter, schema: item, example: field.example };
    return { ...parameter, style: 'form', explode: !field.commaSeparated, schema: { type: 'array', items: item }, example: [field.example] };
}

function toBodyProperty(field: Field, route: Route): Json {
    const text = { description: describeField(field, route) };
    if (field.type === 'flag') return { anyOf: [{ type: 'boolean' }, { type: 'string', enum: ['true', 'false'] }], ...text };
    if (field.type === 'integer') return { type: 'integer', ...text };

    const examples = { examples: [field.example] };
    const single = { type: 'string', minLength: 1 };
    if (!field.values)
        return field.list ? { anyOf: [single, { type: 'array', items: { type: 'string' } }], ...text, ...examples } : { ...single, ...text, ...examples };

    const values = Object.keys(field.values);
    const pattern = `\\s*(${values.join('|')})\\s*`;
    const forms: Json[] = [
        { type: 'string', enum: values },
        ...(field.commaSeparated ? [{ type: 'string', pattern: `^${pattern}(,${pattern})*$`, description: 'More values, separated by commas.' }] : []),
    ];
    return { anyOf: [...forms, ...(field.list ? [{ type: 'array', items: { anyOf: forms } }] : [])], ...text, ...examples };
}

function toBodySchema(route: Route): Json {
    const { fields, unknownFields, flagInsteadOfFilter: flag } = route;
    const required = Object.keys(fields).filter((name) => (fields[name] as { required?: true }).required);
    const filters = Object.keys(fields).filter((name) => name !== flag);
    return {
        type: 'object',
        ...(required.length > 0 && { required }),
        properties: Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, toBodyProperty(field, route)])),
        ...(unknownFields === 'refused' && { additionalProperties: false }),
        ...(flag && {
            oneOf: [
                {
                    title: 'A filter',
                    description: `At least one field of the filter, without "${flag}": true.`,
                    properties: { [flag]: { enum: [false, 'false'] } },
                    anyOf: filters.map((name) => ({ required: [name] })),
                },
                {
                    title: 'Everything',
                    description: `Only "${flag}": true.`,
                    required: [flag],
                    properties: { [flag]: { enum: [true, 'true'] } },
                    maxProperties: 1,
                },
            ],
        }),
    };
}

function describeFieldRules({ method, fields, unknownFields, blankFields }: Route): string | false {
    if (Object.keys(fields).length === 0) return false;
    const noun = method === 'GET' ? 'parameter' : 'field';
    return joinText(
        blankFields === 'ignored' ? `An empty ${noun} is the same as a missing one.` : `A blank ${noun} ("" or null) is an error.`,
        unknownFields === 'ignored' ? `An unknown ${noun} is ignored.` : `An unknown ${noun} is an error.`,
    );
}

const jsonContent = (schema: Json): Json => ({ 'application/json': { schema } });

const toParameters = (route: Route): Json[] => Object.entries(route.fields).map(([name, field]) => toParameter(name, field, route));

function toOperation(operationId: string, route: Route): Json {
    const { method, tag, summary, response, errors } = route;
    return {
        operationId,
        tags: [tag],
        summary,
        description: joinText(route.description, describeFieldRules(route)),
        ...(method === 'GET' ? { parameters: toParameters(route) } : { requestBody: { required: true, content: jsonContent(toBodySchema(route)) } }),
        responses: {
            200: { description: response.description, content: jsonContent(toJsonSchema(response.schema)) },
            ...Object.fromEntries(
                Object.entries(errors).map(([status, text]) => [status, { description: text, content: jsonContent(toJsonSchema(errorSchema)) }]),
            ),
        },
    };
}

export function createOpenApiDocument(version: string): Json {
    const routes = Object.entries<Route>(apiRoutes);
    return {
        openapi: '3.1.0',
        info: { title: 'mongodash dashboard API', version, description, license: { name: 'MIT', identifier: 'MIT' } },
        servers: [
            {
                url: '{mountPath}',
                description: 'Your application',
                variables: { mountPath: { default: '/dashboard', description: 'The path where your application mounts serveDashboard.' } },
            },
        ],
        security: [],
        tags: [...new Set(routes.map(([, { tag }]) => tag))].map((name) => ({ name })),
        paths: Object.fromEntries(routes.map(([name, route]) => [route.path, { [route.method.toLowerCase()]: toOperation(name, route) }])),
        components: { schemas: Object.fromEntries(Object.entries(components).map(([name, schema]) => [name, toJsonSchema(schema, true)])) },
    };
}

function run(isCheck: boolean): void {
    const { version } = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    const content = `${JSON.stringify(createOpenApiDocument(version), null, 2)}\n`;
    const file = path.join(rootDir, outputFile);
    if (!isCheck) {
        fs.writeFileSync(file, content);
        return;
    }

    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) {
        throw new Error(`${outputFile} is missing or old. Run "npm run build".`);
    }
    const [{ files }] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], { cwd: rootDir, encoding: 'utf8' }));
    if (!files.some((packed: { path: string }) => packed.path === outputFile)) {
        throw new Error(`${outputFile} is not in the package.`);
    }
}

if (require.main === module) {
    run(process.argv.includes('--check'));
}
