import { parseBooleanInput, validateWeightGroupConfig } from "../../helpers/weightPricing.helper";
import { Request, Response } from "express";
import { db } from "../../models/connection";
import {
    food,
    foodVariations,
    variationOptions,
    restaurants,
    categories,
    subcategories,
    addons,
    cartItems,
    favorites,
    orderItems,
    branchMenuItems,
} from "../../models/schema";
import { eq, inArray, and } from "drizzle-orm";
import { activeFoodCondition, activeSubcategoryCondition } from "../../helpers/foodConditions";
import { SuccessResponse } from "../../utils/response";
import { NotFound } from "../../Errors/NotFound";
import { BadRequest } from "../../Errors/BadRequest";
import { v4 as uuidv4 } from "uuid";
import { saveBase64Image, handleImageUpdate } from "../../utils/handleImages";
import { attachOptionAddons, saveOptionAddons, validateVariationOptionAddons } from "../../helpers/optionAddons.helper";

// =============================================
// 🛠️ دالة مساعدة لاستخراج الإضافات بأي شكل (FormData أو JSON)
// =============================================
const extractAddons = (body: any): { isProvided: boolean, ids: string[] } => {
    const addonKeys = Object.keys(body).filter(k => 
        k === 'addonsId' || k === 'addons' || k === 'addonIds' || 
        k.startsWith('addonsId[') || k.startsWith('addons[')
    );

    if (addonKeys.length === 0) {
        return { isProvided: false, ids: [] };
    }

    let parsedAddons: any[] = [];
    
    for (const key of addonKeys) {
        const val = body[key];
        if (typeof val === 'string') {
            if (val.trim() === '') continue; 
            try {
                const parsed = JSON.parse(val);
                Array.isArray(parsed) ? parsedAddons.push(...parsed) : parsedAddons.push(parsed);
            } catch {
                val.includes(',') ? parsedAddons.push(...val.split(',')) : parsedAddons.push(val);
            }
        } else if (Array.isArray(val)) {
            parsedAddons.push(...val);
        } else {
            parsedAddons.push(val);
        }
    }

    const ids = [...new Set(
        parsedAddons.map((item: any) => {
            if (typeof item === 'object' && item !== null) {
                return item.id || item.value || item.addonId || item._id;
            }
            return item;
        }).filter((id: any) => typeof id === 'string' && id.trim() !== '')
    )];

    return { isProvided: true, ids };
};

// =============================================
// CREATE Food
// =============================================
export const createFood = async (req: Request, res: Response) => {

    const {
        name,
        nameAr,
        nameFr,
        description,
        descriptionAr,
        descriptionFr,
        image,
        restaurantid,
        categoryid,
        subcategoryid,
        foodtype,
        Nutrition,
        allergen_ingredients,
        is_Halal,
        startTime,
        endTime,
        search_tags,
        price,
        discount_type,
        discount_value,
        Maximum_Purchase,
        stock_type,
        status,
        variations,
    } = req.body;

    if (
        !name ||
        !nameAr ||
        !nameFr ||
        !description ||
        !descriptionAr ||
        !descriptionFr ||
        !image ||
        !categoryid ||
        !subcategoryid ||
        !startTime ||
        !endTime ||
        !price
    ) {
        throw new BadRequest("Missing required fields");
    }

    const existingRestaurant = await db
        .select()
        .from(restaurants)
        .where(eq(restaurants.id, restaurantid))
        .limit(1);

    if (!existingRestaurant[0]) {
        throw new BadRequest("Restaurant not found");
    }

    const existingCategory = await db
        .select()
        .from(categories)
        .where(eq(categories.id, categoryid))
        .limit(1);

    if (!existingCategory[0]) {
        throw new BadRequest("Category not found");
    }

    const existingSub = await db
        .select()
        .from(subcategories)
        .where(and(eq(subcategories.id, subcategoryid), activeSubcategoryCondition))
        .limit(1);

    if (!existingSub[0]) {
        throw new BadRequest("Subcategory not found");
    }

    // ==========================================
    // ✅ معالجة الإضافات (Addons) بشكل آمن
    // ==========================================
    const { ids: finalAddonsIds } = extractAddons(req.body);

    if (finalAddonsIds.length > 0) {
        const existingAddons = await db.select({ id: addons.id }).from(addons)
            .where(and(
                inArray(addons.id, finalAddonsIds),
                eq(addons.restaurantid, restaurantid)
            ));

        if (existingAddons.length !== finalAddonsIds.length) {
            throw new BadRequest("One or more Addon IDs are invalid or do not belong to this restaurant");
        }
    }

    const optionAddons = await validateVariationOptionAddons(db, restaurantid, variations);

    let imageUrl: string = "";

    if (image) {
        const result = await saveBase64Image(req, image, "foods");
        imageUrl = result.url;
    }

    if (!imageUrl) {
        throw new BadRequest("Image is required.");
    }

    const foodId = uuidv4();

    await db.insert(food).values({
        id: foodId,
        name,
        nameAr,
        nameFr,
        description,
        descriptionAr,
        descriptionFr,
        image: imageUrl,
        restaurantid,
        categoryid,
        subcategoryid,
        foodtype: foodtype || "veg",
        Nutrition: Nutrition || null,
        allergen_ingredients: allergen_ingredients || null,
        is_Halal: is_Halal ?? false,
        addonsId: finalAddonsIds, // ✅ حفظ المصفوفة النظيفة
        startTime,
        endTime,
        search_tags: search_tags || null,
        price: price.toString(),
        discount_type: discount_type || "percentage",
        discount_value: discount_value?.toString() || null,
        Maximum_Purchase: Maximum_Purchase || null,
        stock_type: stock_type || "unlimited",
        status: status || "active",
    });

    // variations tables
    if (variations && Array.isArray(variations)) {
        for (const [variationIndex, variation] of variations.entries()) {
            const variationId = uuidv4();

            await db.insert(foodVariations).values({
                id: variationId,
                foodId,
                name: variation.name,
                nameAr: variation.nameAr,
                nameFr: variation.nameFr,
                isRequired: variation.isRequired || false,
                selectionType: variation.selectionType || "single",
                min: variation.min || null,
                max: variation.max || null,
                status: variation.status !== undefined ? variation.status : true,
            });

            if (variation.options && Array.isArray(variation.options)) {
                for (const [optionIndex, option] of variation.options.entries()) {
                    const optionId = uuidv4();
                    await db.insert(variationOptions).values({
                        id: optionId,
                        variationId,
                        optionName: option.optionName,
                        optionNameAr: option.optionNameAr,
                        optionNameFr: option.optionNameFr,
                        additionalPrice: option.additionalPrice?.toString() || "0",
                        status: option.status !== undefined ? option.status : true,
                        isDefault: option.isDefault !== undefined ? option.isDefault : false,
                    });
                    const links = optionAddons.get(`${variationIndex}:${optionIndex}`);
                    if (links?.length) await saveOptionAddons(db, optionId, links);
                }
            }
        }
    }

    return SuccessResponse(
        res,
        {
            message: "Create food success",
            data: { id: foodId }
        },
        201
    );
};

// =============================================
// GET ALL Foods (Optimized)
// =============================================
export const getAllFoods = async (req: Request, res: Response) => {
    const rawFoods = await db.select({
        id: food.id,
        name: food.name,
        nameAr: food.nameAr,
        nameFr: food.nameFr,
        description: food.description,
        descriptionAr: food.descriptionAr,
        descriptionFr: food.descriptionFr,
        image: food.image,
        restaurantid: food.restaurantid,
        categoryid: food.categoryid,
        subcategoryid: food.subcategoryid,
        foodtype: food.foodtype,
        Nutrition: food.Nutrition,
        allergen_ingredients: food.allergen_ingredients,
        is_Halal: food.is_Halal,
        addonsId: food.addonsId,
        startTime: food.startTime,
        endTime: food.endTime,
        search_tags: food.search_tags,
        price: food.price,
        discount_type: food.discount_type,
        discount_value: food.discount_value,
        Maximum_Purchase: food.Maximum_Purchase,
        stock_type: food.stock_type,
        status: food.status,
        createdAt: food.createdAt,
        updatedAt: food.updatedAt,

        restaurant_id: restaurants.id,
        restaurant_name: restaurants.name,
        restaurant_nameAr: restaurants.nameAr,
        restaurant_nameFr: restaurants.nameFr,

        category_name: categories.name,
        category_nameAr: categories.nameAr,
        category_nameFr: categories.nameFr,

        subcategory_name: subcategories.name,
        subcategory_nameAr: subcategories.nameAr,
        subcategory_nameFr: subcategories.nameFr,
    })
        .from(food)
        .leftJoin(restaurants, eq(food.restaurantid, restaurants.id))
        .leftJoin(categories, eq(food.categoryid, categories.id))
        .leftJoin(subcategories, eq(food.subcategoryid, subcategories.id))
        .where(activeFoodCondition);

    if (rawFoods.length === 0) {
        return SuccessResponse(res, { message: "Get all foods success", data: [] });
    }

    const allFoods = rawFoods.map(f => {
        // فك تشفير الإضافات لضمان رجوعها كمصفوفة نظيفة
        let safeAddons = f.addonsId;
        if (typeof safeAddons === 'string') {
            try { safeAddons = JSON.parse(safeAddons); } catch (e) { safeAddons = []; }
        }
        const cleanAddonsArray = Array.isArray(safeAddons) ? safeAddons.filter((id: any) => typeof id === 'string' && id.trim() !== '') : [];

        return {
            id: f.id,
            name: f.name,
            nameAr: f.nameAr,
            nameFr: f.nameFr,
            description: f.description,
            descriptionAr: f.descriptionAr,
            descriptionFr: f.descriptionFr,
            image: f.image,
            price: f.price,
            addonsId: cleanAddonsArray, // ✅

            restaurant: f.restaurant_id
                ? { id: f.restaurant_id, name: f.restaurant_name, nameAr: f.restaurant_nameAr, nameFr: f.restaurant_nameFr }
                : null,

            category: f.category_name
                ? { name: f.category_name, nameAr: f.category_nameAr, nameFr: f.category_nameFr }
                : null,

            subcategory: f.subcategory_name
                ? { name: f.subcategory_name, nameAr: f.subcategory_nameAr, nameFr: f.subcategory_nameFr }
                : null,
        };
    });

    return SuccessResponse(res, {
        message: "Get all foods success",
        data: allFoods
    });
};

// =============================================
// GET Food By ID (FIXED SELECT)
// =============================================
export const getFoodById = async (req: Request, res: Response) => {
    const { id } = req.params;

    const foodItem = await db.select({
        id: food.id,
        name: food.name,
        nameAr: food.nameAr,
        nameFr: food.nameFr,
        description: food.description,
        descriptionAr: food.descriptionAr,
        descriptionFr: food.descriptionFr,
        image: food.image,
        restaurantid: food.restaurantid,
        categoryid: food.categoryid,
        subcategoryid: food.subcategoryid,
        foodtype: food.foodtype,
        Nutrition: food.Nutrition,
        allergen_ingredients: food.allergen_ingredients,
        is_Halal: food.is_Halal,
        addonsId: food.addonsId,
        startTime: food.startTime,
        endTime: food.endTime,
        search_tags: food.search_tags,
        price: food.price,
        discount_type: food.discount_type,
        discount_value: food.discount_value,
        Maximum_Purchase: food.Maximum_Purchase,
        stock_type: food.stock_type,
        status: food.status,
        sold_by: food.sold_by,
        weight_unit: food.weight_unit,
        allow_custom_weight: food.allow_custom_weight,
        createdAt: food.createdAt,
        updatedAt: food.updatedAt,
        restaurant: {
            id: restaurants.id,
            name: restaurants.name,
            nameAr: restaurants.nameAr,
            nameFr: restaurants.nameFr,
        },
        category: {
            id: categories.id,
            name: categories.name,
            nameAr: categories.nameAr,
            nameFr: categories.nameFr,
        },
        subcategory: {
            id: subcategories.id,
            name: subcategories.name,
            nameAr: subcategories.nameAr,
            nameFr: subcategories.nameFr,
        },
    })
        .from(food)
        .leftJoin(restaurants, eq(food.restaurantid, restaurants.id))
        .leftJoin(categories, eq(food.categoryid, categories.id))
        .leftJoin(subcategories, eq(food.subcategoryid, subcategories.id))
        .where(and(eq(food.id, id), activeFoodCondition))
        .limit(1);

    if (!foodItem[0]) throw new NotFound("Food not found");

    const vars = await db.select().from(foodVariations).where(eq(foodVariations.foodId, id));
    const varIds = vars.map(v => v.id);

    const opts = varIds.length
        ? await attachOptionAddons(db, await db.select().from(variationOptions).where(inArray(variationOptions.variationId, varIds)))
        : [];

    const variations = vars.map(v => ({
        ...v,
        options: opts.filter(o => o.variationId === v.id)
    }));

    // فك تشفير الإضافات وإرجاعها بشكل نضيف
    let safeAddons = foodItem[0].addonsId;
    if (typeof safeAddons === 'string') {
        try { safeAddons = JSON.parse(safeAddons); } catch (e) { safeAddons = []; }
    }
    const addonsArray = Array.isArray(safeAddons) ? safeAddons : [];
    const cleanAddonsArray = addonsArray.filter((aid: any) => typeof aid === 'string' && aid.trim() !== '');

    return SuccessResponse(res, {
        message: "Get food by id success",
        data: { 
            ...foodItem[0], 
            addonsId: cleanAddonsArray,
            variations 
        }
    });
};

// =============================================
// UPDATE Food
// =============================================
export const updateFood = async (req: Request, res: Response) => {
    const { id } = req.params;
    const data = req.body;
    
    const userId = req.user?.id;
    const userType = req.user?.type; 

    if (!userId) {
        throw new BadRequest("User ID missing or unauthorized");
    }

    const isSuperAdmin = userType === "super_admin";
    
    const queryCondition = isSuperAdmin
        ? eq(food.id, id)
        : and(eq(food.id, id), eq(food.restaurantid, userId));

    const existingFood = await db
        .select()
        .from(food)
        .where(and(queryCondition, activeFoodCondition))
        .limit(1);

    if (!existingFood[0]) {
        throw new NotFound("Food not found or you don't have permission to edit it");
    }

    // Addons linked to variation options: validated before any write
    const optionAddons = await validateVariationOptionAddons(db, existingFood[0].restaurantid, data.variations);

    const allowedFields = [
        "name",
        "nameAr",
        "nameFr",
        "description",
        "descriptionAr",
        "descriptionFr",
        "price",
        "categoryid",
        "subcategoryid",
        "status",
        "image"
    ];

    const updateData: Record<string, any> = {
        updatedAt: new Date(), 
    };

    for (const key of allowedFields) {
        if (data[key] !== undefined) {
            if (key === "image" && data[key] && typeof data[key] === "string" && data[key].startsWith("data:image")) {
                updateData[key] = await handleImageUpdate(
                    req,
                    existingFood[0].image,
                    data[key],
                    "foods"
                );
            } 
            else {
                updateData[key] = data[key];
            }
        }
    }

    // ==========================================
    // ✅ معالجة الـ Addons بشكل مخصص وآمن 
    // ==========================================
    const { isProvided, ids: finalAddonsIds } = extractAddons(data);

    if (isProvided) {
        if (finalAddonsIds.length > 0) {
            const existingAddons = await db.select({ id: addons.id }).from(addons)
                .where(and(
                    inArray(addons.id, finalAddonsIds),
                    eq(addons.restaurantid, existingFood[0].restaurantid)
                ));

            if (existingAddons.length !== finalAddonsIds.length) {
                throw new BadRequest("One or more Addon IDs are invalid or do not belong to this restaurant");
            }
        }
        updateData.addonsId = finalAddonsIds; // ✅ تحديث البيانات بالمصفوفة النظيفة
    }

    // categories processing logic 
    const incomingCategoryId = data.categoryid ?? data.categoryId;
    if (incomingCategoryId !== undefined) {
        updateData.categoryid = incomingCategoryId === "" ? null : incomingCategoryId;
    }
    const incomingSubcategoryId = data.subcategoryid ?? data.subcategoryId;
    if (incomingSubcategoryId !== undefined) {
        updateData.subcategoryid = incomingSubcategoryId === "" ? null : incomingSubcategoryId;
    }

    // ⚖️ Weight groups: when variations are sent, validate the resulting setup BEFORE any write
    // (same rules as the restaurant panel: one single-select weight group on weight foods only,
    // weight_value > 0 and unique inside it, none on normal groups, allow_custom_weight = false needs one).
    let weightConfig: ReturnType<typeof validateWeightGroupConfig> | null = null;
    if (Array.isArray(data.variations)) {
        const storedVars = await db.select().from(foodVariations).where(eq(foodVariations.foodId, id));
        const storedOpts = storedVars.length > 0
            ? await db.select().from(variationOptions).where(inArray(variationOptions.variationId, storedVars.map(v => v.id)))
            : [];
        weightConfig = validateWeightGroupConfig({
            soldBy: existingFood[0].sold_by,
            weightUnit: existingFood[0].weight_unit,
            allowCustomWeight: existingFood[0].allow_custom_weight,
            variations: data.variations.map((v: any) => {
                const stored = v.id ? storedVars.find(sv => sv.id === v.id) : undefined;
                const flag = parseBooleanInput(v.isWeightGroup ?? v.is_weight_group);
                return {
                    name: v.name ?? stored?.name,
                    isWeightGroup: flag !== undefined ? flag : Boolean(stored?.isWeightGroup),
                    selectionType: v.selectionType ?? stored?.selectionType,
                    options: (Array.isArray(v.options) ? v.options : []).map((o: any) => {
                        const storedOpt = o.id ? storedOpts.find(so => so.id === o.id) : undefined;
                        const wv = o.weightValue ?? o.weight_value;
                        return { optionName: o.optionName ?? storedOpt?.optionName, weightValue: wv !== undefined ? wv : (storedOpt?.weightValue ?? null) };
                    }),
                };
            }),
        });
    }

    if (Object.keys(updateData).length > 1) {
        await db.update(food).set(updateData).where(queryCondition);
    }

    // ===========================
    // ✅ Variations Update
    // ===========================
    // ✅ Variations Update (Non-destructive Upsert)
    // ===========================
    if (data.variations && Array.isArray(data.variations)) {
        const oldVars = await db
            .select()
            .from(foodVariations)
            .where(eq(foodVariations.foodId, id));

        const oldVarIds = oldVars.map(v => v.id);
        const oldOptions = oldVarIds.length > 0
            ? await db.select().from(variationOptions).where(inArray(variationOptions.variationId, oldVarIds))
            : [];

        const incomingVarIds = new Set<string>();
        const incomingOptIds = new Set<string>();

        for (const [variationIndex, variation] of (data.variations as any[]).entries()) {
            let variationId = variation.id;
            const existingVar = variationId ? oldVars.find(v => v.id === variationId) : null;
            const weightGroup = weightConfig?.weightGroups.get(variationIndex);

            if (existingVar) {
                // Update existing variation
                await db.update(foodVariations).set({
                    name: variation.name,
                    nameAr: variation.nameAr ?? existingVar.nameAr,
                    nameFr: variation.nameFr ?? existingVar.nameFr,
                    isRequired: weightGroup ? weightGroup.isRequired : (variation.isRequired !== undefined ? variation.isRequired : existingVar.isRequired),
                    selectionType: weightGroup ? weightGroup.selectionType : (variation.selectionType || existingVar.selectionType),
                    min: weightGroup ? null : (variation.min !== undefined ? variation.min : existingVar.min),
                    max: weightGroup ? null : (variation.max !== undefined ? variation.max : existingVar.max),
                    status: variation.status !== undefined ? variation.status : existingVar.status,
                    isWeightGroup: Boolean(weightGroup),
                }).where(eq(foodVariations.id, variationId));
            } else {
                // Insert new variation
                variationId = variationId || uuidv4();
                await db.insert(foodVariations).values({
                    id: variationId,
                    foodId: id,
                    name: variation.name,
                    nameAr: variation.nameAr || '',
                    nameFr: variation.nameFr || '',
                    isRequired: weightGroup ? weightGroup.isRequired : (variation.isRequired || false),
                    selectionType: weightGroup ? weightGroup.selectionType : (variation.selectionType || "single"),
                    min: weightGroup ? null : (variation.min ?? null),
                    max: weightGroup ? null : (variation.max ?? null),
                    status: variation.status !== undefined ? variation.status : true,
                    isWeightGroup: Boolean(weightGroup),
                });
            }
            incomingVarIds.add(variationId);

            // Handle options for this variation
            if (variation.options && Array.isArray(variation.options)) {
                for (const [optionIndex, option] of (variation.options as any[]).entries()) {
                    let optionId = option.id;
                    const existingOpt = optionId ? oldOptions.find(o => o.id === optionId) : null;
                    const optionWeightValue = weightConfig?.weightValues.get(`${variationIndex}:${optionIndex}`) ?? null;

                    const additionalPriceStr = option.additionalPrice !== undefined && option.additionalPrice !== null
                        ? option.additionalPrice.toString()
                        : "0";

                    if (existingOpt) {
                        // Update existing option (preserves UUID!)
                        await db.update(variationOptions).set({
                            variationId,
                            optionName: option.optionName,
                            optionNameAr: option.optionNameAr ?? existingOpt.optionNameAr,
                            optionNameFr: option.optionNameFr ?? existingOpt.optionNameFr,
                            additionalPrice: additionalPriceStr,
                            weightValue: optionWeightValue,
                            status: option.status !== undefined ? option.status : existingOpt.status,
                            isDefault: option.isDefault !== undefined ? option.isDefault : existingOpt.isDefault,
                        }).where(eq(variationOptions.id, optionId));
                    } else {
                        // Insert new option
                        optionId = optionId || uuidv4();
                        await db.insert(variationOptions).values({
                            id: optionId,
                            variationId,
                            optionName: option.optionName,
                            optionNameAr: option.optionNameAr || '',
                            optionNameFr: option.optionNameFr || '',
                            additionalPrice: additionalPriceStr,
                            weightValue: optionWeightValue,
                            status: option.status !== undefined ? option.status : true,
                            isDefault: option.isDefault !== undefined ? option.isDefault : false,
                        });
                    }
                    incomingOptIds.add(optionId);

                    // Linked addons (not sent = keep the stored links)
                    const links = optionAddons.get(`${variationIndex}:${optionIndex}`);
                    if (links) await db.transaction((tx) => saveOptionAddons(tx, optionId, links));
                }
            }
        }

        // Delete options that were explicitly removed
        const optionsToDelete = oldOptions.filter(o => !incomingOptIds.has(o.id));
        if (optionsToDelete.length > 0) {
            await db.delete(variationOptions).where(inArray(variationOptions.id, optionsToDelete.map(o => o.id)));
        }

        // Delete variations that were explicitly removed
        const varsToDelete = oldVars.filter(v => !incomingVarIds.has(v.id));
        if (varsToDelete.length > 0) {
            await db.delete(foodVariations).where(inArray(foodVariations.id, varsToDelete.map(v => v.id)));
        }
    }

    const updatedFood = await db
        .select()
        .from(food)
        .where(eq(food.id, id))
        .limit(1);

    return SuccessResponse(res, {
        message: "Update food success",
        data: updatedFood[0] || null
    });
};

// =============================================
// DELETE Food
// =============================================
export const deleteFood = async (req: Request, res: Response) => {
    const { id } = req.params;

    const existingFood = await db.select().from(food).where(eq(food.id, id)).limit(1);
    if (!existingFood[0]) throw new NotFound("Food not found");

    const inOrders = await db.select().from(orderItems).where(eq(orderItems.foodId, id)).limit(1);
    if (inOrders[0]) {
        throw new BadRequest("Cannot delete this food because it is associated with existing orders. Please set its status to inactive instead.");
    }

    await db.delete(cartItems).where(eq(cartItems.foodId, id));
    await db.delete(favorites).where(eq(favorites.foodId, id));
    await db.delete(branchMenuItems).where(eq(branchMenuItems.foodId, id));

    const vars = await db.select().from(foodVariations).where(eq(foodVariations.foodId, id));

    for (const v of vars) {
        await db.delete(variationOptions).where(eq(variationOptions.variationId, v.id));
    }

    await db.delete(foodVariations).where(eq(foodVariations.foodId, id));
    await db.delete(food).where(eq(food.id, id));

    return SuccessResponse(res, { message: "Delete food success" });
};

// =============================================
// GET Foods By Restaurant ID
// =============================================
export const getFoodsByRestaurantId = async (req: Request, res: Response) => {
    const { id: restaurantId } = req.params;

    const foods = await db.select({
        foodObj: food,
        restaurantObj: restaurants,
        categoryObj: categories,
        subcategoryObj: subcategories,
    })
        .from(food)
        .leftJoin(restaurants, eq(food.restaurantid, restaurants.id))
        .leftJoin(categories, eq(food.categoryid, categories.id))
        .leftJoin(subcategories, eq(food.subcategoryid, subcategories.id))
        .where(and(eq(food.restaurantid, restaurantId), activeFoodCondition));

    if (foods.length === 0) {
        return SuccessResponse(res, { message: "No foods found", data: [] });
    }

    const formatted = foods.map(row => {
        let safeAddons = row.foodObj.addonsId;
        if (typeof safeAddons === 'string') {
            try { safeAddons = JSON.parse(safeAddons); } catch (e) { safeAddons = []; }
        }
        const cleanAddonsArray = Array.isArray(safeAddons) ? safeAddons.filter((aid: any) => typeof aid === 'string' && aid.trim() !== '') : [];

        return {
            ...row.foodObj,
            addonsId: cleanAddonsArray,
            restaurant: row.restaurantObj ? { id: row.restaurantObj.id, name: row.restaurantObj.name } : null,
            category: row.categoryObj ? { id: row.categoryObj.id, name: row.categoryObj.name } : null,
            subcategory: row.subcategoryObj ? { id: row.subcategoryObj.id, name: row.subcategoryObj.name } : null,
        };
    });

    const foodIds = formatted.map(f => f.id);

    const vars = await db.select().from(foodVariations).where(inArray(foodVariations.foodId, foodIds));
    const varIds = vars.map(v => v.id);

    const opts = varIds.length
        ? await attachOptionAddons(db, await db.select().from(variationOptions).where(inArray(variationOptions.variationId, varIds)))
        : [];

    const result = formatted.map(f => {
        const foodVars = vars
            .filter(v => v.foodId === f.id)
            .map(v => ({
                ...v,
                options: opts.filter(o => o.variationId === v.id)
            }));
        return { ...f, variations: foodVars };
    });

    return SuccessResponse(res, { message: "Get foods by restaurant id success", data: result });
};

export const getFoodSelectData = async (req: Request, res: Response) => {
    const allRestaurants = await db
        .select({ id: restaurants.id, name: restaurants.name })
        .from(restaurants)
        .where(eq(restaurants.status, "active"));

    const allCategories = await db
        .select({ id: categories.id, name: categories.name })
        .from(categories)
        .where(eq(categories.status, "active"));

    const allSubcategories = await db
        .select({
            id: subcategories.id,
            name: subcategories.name,
            categoryId: subcategories.categoryId
        })
        .from(subcategories)
        .where(and(eq(subcategories.status, "active"), activeSubcategoryCondition));

    const allAddons = await db
        .select({ id: addons.id, name: addons.name })
        .from(addons)
        .where(eq(addons.status, "active"));

    return SuccessResponse(res, {
        message: "Get food select data success",
        data: {
            allRestaurants,
            allCategories,
            allSubcategories,
            allAddons
        }
    });
};

// =============================================
// TOGGLE Variation Status
// =============================================
export const toggleVariationStatus = async (req: Request, res: Response) => {
    const { id } = req.params;
    const { status } = req.body;

    if (typeof status !== "boolean") {
        throw new BadRequest("Status must be a boolean");
    }

    const existing = await db.select().from(foodVariations).where(eq(foodVariations.id, id)).limit(1);
    if (!existing[0]) throw new NotFound("Variation not found");

    await db.update(foodVariations)
        .set({ status })
        .where(eq(foodVariations.id, id));

    return SuccessResponse(res, { message: "Variation status updated successfully" });
};

// =============================================
// TOGGLE Option Status
// =============================================
export const toggleOptionStatus = async (req: Request, res: Response) => {
    const { id } = req.params;
    const { status } = req.body;

    if (typeof status !== "boolean") {
        throw new BadRequest("Status must be a boolean");
    }

    const existing = await db.select().from(variationOptions).where(eq(variationOptions.id, id)).limit(1);
    if (!existing[0]) throw new NotFound("Option not found");

    await db.update(variationOptions)
        .set({ status })
        .where(eq(variationOptions.id, id));

    return SuccessResponse(res, { message: "Option status updated successfully" });
};

// =============================================
// 🌟 NEW: TOGGLE Option Default (Smart Toggle)
// =============================================
export const toggleOptionDefault = async (req: Request, res: Response) => {
    const { id } = req.params; 
    const { isDefault } = req.body;

    if (typeof isDefault !== "boolean") {
        throw new BadRequest("isDefault must be a boolean");
    }

    const existing = await db.select().from(variationOptions).where(eq(variationOptions.id, id)).limit(1);
    
    if (!existing[0]) throw new NotFound("Option not found");

    const variationId = existing[0].variationId;

    if (isDefault === true) {
        await db.update(variationOptions)
            .set({ isDefault: false })
            .where(eq(variationOptions.variationId, variationId));
    }

    await db.update(variationOptions)
        .set({ isDefault })
        .where(eq(variationOptions.id, id));

    return SuccessResponse(res, { message: "Option default status updated successfully" });
};