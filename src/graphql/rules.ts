import {
    GraphQLError,
    Kind,
    NoSchemaIntrospectionCustomRule,
    type OperationDefinitionNode,
    type SelectionSetNode,
    type ValidationContext,
    type ValidationRule,
} from "graphql";
import { MAX_PAGE_LIMIT } from "../lib/validation/validation.js";
import { COMMENT_LIMITS } from "../modules/comment/model/comment.model.js";

export const GRAPHQL_LIMITS = Object.freeze({
    maxDepth: 6,
    maxRootFields: 10,
    maxFields: 200,
    maxListLimit: MAX_PAGE_LIMIT,
    maxRepliesLimit: COMMENT_LIMITS.previewRepliesMax,
});

interface Shape {
    depth: number;
    fields: number;
    rootFields: number;
}

const walk = (
    selectionSet: SelectionSetNode,
    context: ValidationContext,
    depth: number,
    shape: Shape,
    visiting: Set<string>
): void => {
    for (const selection of selectionSet.selections) {
        if (shape.fields > GRAPHQL_LIMITS.maxFields) return;

        if (selection.kind === Kind.FIELD) {
            if (selection.name.value.startsWith("__")) continue;
            shape.fields += 1;
            if (depth === 0) shape.rootFields += 1;
            shape.depth = Math.max(shape.depth, depth + 1);
            if (selection.selectionSet) walk(selection.selectionSet, context, depth + 1, shape, visiting);
        } else if (selection.kind === Kind.INLINE_FRAGMENT) {
            walk(selection.selectionSet, context, depth, shape, visiting);
        } else {
            const name = selection.name.value;
            const fragment = context.getFragment(name);
            if (!fragment || visiting.has(name)) continue;
            visiting.add(name);
            walk(fragment.selectionSet, context, depth, shape, visiting);
            visiting.delete(name);
        }
    }
};

const shapeOf = (node: OperationDefinitionNode, context: ValidationContext): Shape => {
    const shape: Shape = { depth: 0, fields: 0, rootFields: 0 };
    walk(node.selectionSet, context, 0, shape, new Set());
    return shape;
};

export const depthLimitRule =
    (maxDepth: number): ValidationRule =>
    (context) => ({
        OperationDefinition(node) {
            const { depth } = shapeOf(node, context);
            if (depth > maxDepth) {
                context.reportError(
                    new GraphQLError(`Query is too deep: ${depth} levels, the maximum is ${maxDepth}`, { nodes: node })
                );
            }
        },
    });

export const operationSizeRule =
    ({ maxRootFields, maxFields }: { maxRootFields: number; maxFields: number }): ValidationRule =>
    (context) => ({
        OperationDefinition(node) {
            const { fields, rootFields } = shapeOf(node, context);
            if (rootFields > maxRootFields) {
                context.reportError(
                    new GraphQLError(`An operation can have at most ${maxRootFields} root fields`, { nodes: node })
                );
            }
            if (fields > maxFields) {
                context.reportError(new GraphQLError(`An operation can select at most ${maxFields} fields`, { nodes: node }));
            }
        },
    });

export const listLimitRule: ValidationRule = (context) => ({
    Field(node) {
        const limit = node.arguments?.find((argument) => argument.name.value === "limit");
        if (!limit || limit.value.kind !== Kind.INT) return;

        const isReplyPreview = context.getParentType()?.name === "Comment" && node.name.value === "replies";
        const max = isReplyPreview ? GRAPHQL_LIMITS.maxRepliesLimit : GRAPHQL_LIMITS.maxListLimit;
        if (Number(limit.value.value) > max) {
            context.reportError(new GraphQLError(`limit must be at most ${max}`, { nodes: limit }));
        }
    },
});

export function graphqlValidationRules(isProduction: boolean): ValidationRule[] {
    return [
        depthLimitRule(GRAPHQL_LIMITS.maxDepth),
        operationSizeRule(GRAPHQL_LIMITS),
        listLimitRule,
        ...(isProduction ? [NoSchemaIntrospectionCustomRule] : []),
    ];
}
