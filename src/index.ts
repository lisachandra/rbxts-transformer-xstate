import * as ts from 'typescript';

/**
 * Helper function to determine if a CallExpression represents an XState `createMachine` call.
 * This includes direct calls like `createMachine(...)` and chained calls like `setup({}).createMachine(...)`.
 * @param callExpression The CallExpression node to check.
 * @returns True if it's an XState createMachine call, false otherwise.
 */
function isCreateMachineCallExpression(callExpression: ts.CallExpression): boolean {
    // Case 1: Direct `createMachine(...)` call
    if (ts.isIdentifier(callExpression.expression) && callExpression.expression.text === 'createMachine') {
        return true;
    }
    // Case 2: `setup({}).createMachine(...)` call
    else if (
        ts.isPropertyAccessExpression(callExpression.expression) &&
        ts.isIdentifier(callExpression.expression.name) &&
        callExpression.expression.name.text === 'createMachine' &&
        ts.isCallExpression(callExpression.expression.expression) && // This checks for `setup()` call
        ts.isIdentifier(callExpression.expression.expression.expression) &&
        callExpression.expression.expression.expression.text === 'setup'
    ) {
        return true;
    }
    return false;
}

/**
 * Recursively processes an XState `states` object (or an object whose properties are state definitions)
 * to inject an `_order_` property into its immediate child state definition objects.
 * It also recursively processes any nested `states` objects found within those child definitions.
 *
 * This function expects its `statesObjectLiteral` parameter to be an object literal whose direct
 * properties are individual state definitions (e.g., `{ one: { ... }, two: { ... } }`).
 *
 * @param statesObjectLiteral The `ts.ObjectLiteralExpression` representing a 'states' object.
 * @param factory The NodeFactory for creating AST nodes.
 * @returns A new `ts.ObjectLiteralExpression` with `_order_` properties injected.
 */
function processStatesObjectForOrder(
    statesObjectLiteral: ts.ObjectLiteralExpression,
    factory: ts.NodeFactory
): ts.ObjectLiteralExpression {
    const finalStateProperties: ts.ObjectLiteralElementLike[] = [];
    let currentOrder = 0;

    // Iterate through the properties of the current 'states' object (e.g., 'one', 'seven')
    for (const stateProperty of statesObjectLiteral.properties) {
        // Ensure it's a property assignment like `stateName: { ... }` where `stateName` maps to an object literal
        if (ts.isPropertyAssignment(stateProperty) && ts.isIdentifier(stateProperty.name) && ts.isObjectLiteralExpression(stateProperty.initializer)) {
            // This is a state definition (e.g., `one: { initial: "two", states: { ... } }`)
            const stateDefinitionLiteral = stateProperty.initializer;
            const newStateDefProperties: ts.ObjectLiteralElementLike[] = [];
            let nestedStatesProp: ts.PropertyAssignment | undefined;

            // 1. Add the _order_ property first within the state definition object
            newStateDefProperties.push(
                factory.createPropertyAssignment(
                    factory.createIdentifier('_order_'),
                    factory.createNumericLiteral(currentOrder++)
                )
            );

            // 2. Iterate through the existing properties of the state definition
            //    and add them to the new list, separating out the 'states' property for recursive processing
            for (const innerProp of stateDefinitionLiteral.properties) {
                if (ts.isPropertyAssignment(innerProp) && ts.isIdentifier(innerProp.name) && innerProp.name.text === 'states' && ts.isObjectLiteralExpression(innerProp.initializer)) {
                    nestedStatesProp = innerProp; // Store the nested 'states' property
                } else {
                    newStateDefProperties.push(innerProp); // Add other properties in their original order
                }
            }

            // 3. If a nested 'states' property was found, recursively process it and add it last
            if (nestedStatesProp) {
                // Recursively call processStatesObjectForOrder on the *value* of the nested 'states' property
                const transformedNestedStates = processStatesObjectForOrder(nestedStatesProp.initializer, factory);
                newStateDefProperties.push(
                    factory.updatePropertyAssignment(
                        nestedStatesProp,
                        nestedStatesProp.name,
                        transformedNestedStates
                    )
                );
            }

            // Create the updated state definition object literal with the new properties
            const updatedStateDefinitionLiteral = factory.updateObjectLiteralExpression(
                stateDefinitionLiteral,
                newStateDefProperties
            );

            // Add the updated state property (e.g., `one: { _order_: 0, ...updated content... }`)
            finalStateProperties.push(
                factory.updatePropertyAssignment(
                    stateProperty,
                    stateProperty.name,
                    updatedStateDefinitionLiteral
                )
            );
        } else {
            // Keep non-state-definition properties (e.g., spread properties or non-object values) as they are
            finalStateProperties.push(stateProperty);
        }
    }

    // Return the updated 'states' object literal
    return factory.updateObjectLiteralExpression(statesObjectLiteral, finalStateProperties);
}

/**
 * Main TypeScript transformer function.
 * @param program The TypeScript Program instance.
 * @returns A TransformerFactory that can be used by TypeScript.
 */
export default function transformer(program: ts.Program): ts.TransformerFactory<ts.SourceFile> {
    return (context: ts.TransformationContext) => {
        const factory = context.factory;

        /**
         * The main visitor function that traverses the AST.
         * It looks for VariableStatements, checks for control comments, and applies transformations
         * to XState machine definitions or XState-like object literals with a 'states' property.
         */
        const visitor: ts.Visitor = (node: ts.Node) => {
            // We are interested in VariableStatement nodes (e.g., `const machine = ...;`)
            if (ts.isVariableStatement(node)) {
                const sourceFile = node.getSourceFile();
                const leadingComments = ts.getLeadingCommentRanges(sourceFile.text, node.pos);

                let hasTrackComment = false;
                let hasUntrackComment = false;

                // Check for `// @xstate-track-insertion-order` and `// @xstate-untrack-insertion-order` comments
                if (leadingComments) {
                    for (const comment of leadingComments) {
                        const commentText = sourceFile.text.substring(comment.pos, comment.end);
                        if (commentText.includes('// @xstate-untrack-insertion-order')) {
                            hasUntrackComment = true;
                            break; // Untrack takes precedence, no need to check further
                        }
                        if (commentText.includes('// @xstate-track-insertion-order')) {
                            hasTrackComment = true;
                        }
                    }
                }

                // If `untrack` comment is present, skip any transformation for this VariableStatement
                if (hasUntrackComment) {
                    return ts.visitEachChild(node, visitor, context); // Visit children but don't transform this node
                }

                // Iterate through each declaration in the VariableStatement (e.g., `const x = 1, y = 2;`)
                for (const declaration of node.declarationList.declarations) {
                    if (declaration.initializer) {
                        let shouldProcess = hasTrackComment; // Start with explicit comment status
                        let targetConfigObject: ts.ObjectLiteralExpression | undefined;
                        let isInsideCreateMachineCall = false;

                        // Case 1: Initializer is a CallExpression (potential `createMachine` call)
                        if (ts.isCallExpression(declaration.initializer)) {
                            if (isCreateMachineCallExpression(declaration.initializer)) {
                                // If it's a `createMachine` call and its first argument is an object literal
                                if (declaration.initializer.arguments.length > 0 && ts.isObjectLiteralExpression(declaration.initializer.arguments[0])) {
                                    targetConfigObject = declaration.initializer.arguments[0];
                                    isInsideCreateMachineCall = true;
                                    if (!shouldProcess) {
                                        // Automatically enable processing if it's a createMachine call and no explicit track/untrack comment
                                        shouldProcess = true;
                                    }
                                }
                            }
                        }
                        // Case 2: Initializer is a plain ObjectLiteralExpression and `track` comment is present
                        else if (hasTrackComment && ts.isObjectLiteralExpression(declaration.initializer)) {
                            targetConfigObject = declaration.initializer;
                            // `shouldProcess` is already true here from `hasTrackComment`
                        }

                        // If the node should be processed and we have an object literal to work with
                        if (shouldProcess && targetConfigObject) {
                            const newConfigProperties: ts.ObjectLiteralElementLike[] = [];
                            let statesProperty: ts.PropertyAssignment | undefined;

                            // Find the 'states' property within the target object literal
                            for (const prop of targetConfigObject.properties) {
                                if (
                                    ts.isPropertyAssignment(prop) &&
                                    ts.isIdentifier(prop.name) &&
                                    prop.name.text === 'states' &&
                                    ts.isObjectLiteralExpression(prop.initializer)
                                ) {
                                    statesProperty = prop; // Found the 'states' property
                                } else {
                                    newConfigProperties.push(prop); // Keep other properties as they are
                                }
                            }

                            // Only proceed with transformation if a 'states' property was found,
                            // as `_order_` is specifically for state definitions within 'states' objects.
                            if (statesProperty) {
                                // Recursively process the initializer (value) of the 'states' property
                                const newStatesInitializer = processStatesObjectForOrder(statesProperty.initializer, factory);
                                newConfigProperties.push(
                                    factory.updatePropertyAssignment(
                                        statesProperty,
                                        statesProperty.name,
                                        newStatesInitializer
                                    )
                                );

                                // Create the updated top-level config object
                                const transformedConfigObject = factory.updateObjectLiteralExpression(
                                    targetConfigObject,
                                    newConfigProperties
                                );

                                // If the original declaration was a `createMachine` call, update the call expression
                                if (isInsideCreateMachineCall && ts.isCallExpression(declaration.initializer)) {
                                    const newCallExpression = factory.updateCallExpression(
                                        declaration.initializer,
                                        declaration.initializer.expression,
                                        declaration.initializer.typeArguments,
                                        [transformedConfigObject, ...declaration.initializer.arguments.slice(1)] // Replace first arg, keep others
                                    );
                                    // Update the variable declaration with the new call expression
                                    return factory.updateVariableStatement(
                                        node,
                                        node.modifiers,
                                        factory.updateVariableDeclarationList(
                                            node.declarationList,
                                            [factory.updateVariableDeclaration(
                                                declaration,
                                                declaration.name,
                                                declaration.exclamationToken,
                                                declaration.type,
                                                newCallExpression
                                            )]
                                        )
                                    );
                                } else {
                                    // If it was a plain object literal (with track comment and 'states' property), update the declaration's initializer
                                    return factory.updateVariableStatement(
                                        node,
                                        node.modifiers,
                                        factory.updateVariableDeclarationList(
                                            node.declarationList,
                                            [factory.updateVariableDeclaration(
                                                declaration,
                                                declaration.name,
                                                declaration.exclamationToken,
                                                declaration.type,
                                                transformedConfigObject
                                            )]
                                        )
                                    );
                                }
                            }
                            // If `shouldProcess` is true but no 'states' property was found at the top level,
                            // we do not transform, aligning with the XState-specific `_order_` placement.
                        }
                    }
                }
            }
            // For all other nodes, or if no transformation was applied to a VariableStatement,
            // recursively visit their children
            return ts.visitEachChild(node, visitor, context);
        };

        // Start the transformation by visiting the root of the source file
        return (sourceFile) => ts.visitNode(sourceFile, visitor);
    };
}
