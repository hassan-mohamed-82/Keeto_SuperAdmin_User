import { BadRequest } from "../Errors/BadRequest";
import type { SelectedWeightOption } from "./weightPricing.helper";

export interface FoodVariationRule {
    id: string;
    name: string;
    isRequired: boolean | null;
    selectionType: "single" | "multiple" | string | null;
    isWeightGroup?: boolean | null;
    min?: number | null;
    max?: number | null;
    status?: boolean | null;
}

export interface VariationOptionRule {
    id: string;
    variationId: string;
    optionName: string;
    status?: boolean | null;
    weightValue?: string | number | null;
}

export interface SelectedVariationInput {
    variationId?: string | null;
    optionId?: string | null;
    [key: string]: any;
}

/**
 * Expands and normalizes variation inputs from different client payload shapes:
 * - { variationId, optionId }
 * - { variation_id, option_id }
 * - { id, options: [optId1, optId2] }
 *
 * Entries with an explicit empty `options: []` array represent 0 selections for that group
 * and are omitted. Entries with a missing/invalid `optionId` (and no `options` array) are
 * preserved with `optionId: null` so validation rejects them instead of silently dropping them.
 */
export const expandAndNormalizeVariationInputs = (rawVariations: any): SelectedVariationInput[] => {
    if (!Array.isArray(rawVariations)) return [];

    const result: SelectedVariationInput[] = [];
    for (const v of rawVariations) {
        if (!v || typeof v !== "object") {
            result.push({ variationId: null, optionId: null });
            continue;
        }

        const variationId = v.variationId || v.variation_id || v.id || null;

        if (Array.isArray(v.options)) {
            if (v.options.length === 0) {
                continue;
            }
            for (const opt of v.options) {
                const optionId =
                    typeof opt === "string"
                        ? opt
                        : opt?.optionId || opt?.option_id || opt?.id || null;
                result.push({
                    ...v,
                    variationId,
                    optionId,
                });
            }
        } else {
            const optionId = v.optionId || v.option_id || null;
            result.push({
                ...v,
                variationId,
                optionId,
            });
        }
    }

    return result;
};

/**
 * Validates selected variations/options for a food item against its DB variation rules:
 * - Selected variationId must exist for this food and be active (status !== false).
 * - Selected optionId must exist, belong to that variation, and be active (status !== false).
 * - Duplicate optionIds within the same variation are rejected.
 * - Active required variations (status !== false && isRequired) must have at least 1 option.
 * - Single-select variations (selectionType === "single" or isWeightGroup) allow at most 1 option.
 * - Multiple-select variations enforce min (when required or at least 1 option selected) and max.
 */
export const validateFoodVariationsSelection = (params: {
    dbVariations: FoodVariationRule[];
    dbOptions: VariationOptionRule[];
    selectedVariations: SelectedVariationInput[];
}): {
    normalizedSelections: Array<SelectedVariationInput & { variationId: string; optionId: string }>;
    selectedWeightOptions: SelectedWeightOption[];
} => {
    const { dbVariations, dbOptions, selectedVariations } = params;

    const variationMap = new Map(dbVariations.map((v) => [v.id, v]));
    const optionMap = new Map(dbOptions.map((o) => [o.id, o]));

    const seenOptionIds = new Set<string>();
    const selectedCountByVarId = new Map<string, number>();
    const selectedWeightOptions: SelectedWeightOption[] = [];
    const normalizedSelections: Array<SelectedVariationInput & { variationId: string; optionId: string }> = [];

    for (const selected of selectedVariations) {
        const varId = selected?.variationId;
        const validDbVariation = varId ? variationMap.get(varId) : undefined;
        if (!validDbVariation) {
            throw new BadRequest(`Invalid variation ID sent: ${varId ?? ""}`);
        }
        if (validDbVariation.status === false) {
            throw new BadRequest(`Variation ${validDbVariation.name} is currently unavailable`);
        }

        const optId = selected?.optionId;
        const foundOption = optId ? optionMap.get(optId) : undefined;
        if (!foundOption || foundOption.variationId !== validDbVariation.id) {
            throw new BadRequest(`Invalid option selected for variation: ${validDbVariation.name}`);
        }
        if (foundOption.status === false) {
            throw new BadRequest(`Option ${foundOption.optionName} is currently unavailable`);
        }
        if (seenOptionIds.has(foundOption.id)) {
            throw new BadRequest(`Duplicate option selected for variation: ${validDbVariation.name}`);
        }

        seenOptionIds.add(foundOption.id);
        selectedCountByVarId.set(validDbVariation.id, (selectedCountByVarId.get(validDbVariation.id) ?? 0) + 1);
        selectedWeightOptions.push({
            isWeightGroup: Boolean(validDbVariation.isWeightGroup),
            weightValue: foundOption.weightValue ?? null,
        });
        normalizedSelections.push({
            ...selected,
            variationId: validDbVariation.id,
            optionId: foundOption.id,
        });
    }

    for (const v of dbVariations) {
        if (v.status === false) continue;

        const count = selectedCountByVarId.get(v.id) ?? 0;

        if (v.isRequired && count === 0) {
            throw new BadRequest(`${v.name} is required`);
        }

        const isSingle = Boolean(v.isWeightGroup) || v.selectionType === "single" || !v.selectionType;
        if (isSingle && count > 1) {
            throw new BadRequest(`Only one option can be selected for ${v.name}`);
        }

        const min = v.min != null && v.min > 0 ? v.min : null;
        const max = v.max != null && v.max > 0 ? v.max : null;

        if (min !== null && (v.isRequired || count > 0) && count < min) {
            throw new BadRequest(`Please select at least ${min} option(s) for ${v.name}`);
        }
        if (max !== null && count > max) {
            throw new BadRequest(`You can select at most ${max} option(s) for ${v.name}`);
        }
    }

    return { normalizedSelections, selectedWeightOptions };
};
