import { Request, Response } from "express";
import { db } from "../../models/connection";
import { subcategories, categories, restaurants } from "../../models/schema";
import { eq, and } from "drizzle-orm";
import { activeCategoryCondition, activeSubcategoryCondition } from "../../helpers/foodConditions";
import { SuccessResponse } from "../../utils/response";
import { NotFound } from "../../Errors/NotFound";
import { BadRequest } from "../../Errors/BadRequest";
import { v4 as uuidv4 } from "uuid";

export const createSubcategory = async (req: Request, res: Response) => {
    const { name, nameAr, nameFr, image, categoryId, priority, status, restaurantId } = req.body;

    if (!name || !nameAr || !nameFr || !categoryId) {
        throw new BadRequest("Subcategory name, nameAr, nameFr, and category ID are required");
    }

    // Check if category exists
    const existingCategory = await db
        .select()
        .from(categories)
        .where(eq(categories.id, categoryId))
        .limit(1);

    if (!existingCategory[0]) {
        throw new BadRequest("Category not found");
    }

    const id = uuidv4();

    await db.insert(subcategories).values({
        id,
        name,
        nameAr,
        nameFr,
        image: image || null,
        categoryId,
        priority: priority || "low",
        status: status || "active",
        restaurantId: restaurantId || null,
    });

    return SuccessResponse(res, { message: "Create subcategory success", data: { id } }, 201);
};

export const getAllSubcategories = async (req: Request, res: Response) => {
    const allSubcategories = await db
        .select({
            id: subcategories.id,
            name: subcategories.name,
            nameAr: subcategories.nameAr,
            nameFr: subcategories.nameFr,
            image: subcategories.image,
            categoryId: subcategories.categoryId,
            restaurantId: subcategories.restaurantId,
            priority: subcategories.priority,
            status: subcategories.status,
            createdAt: subcategories.createdAt,
            updatedAt: subcategories.updatedAt,
            category: {
                id: categories.id,
                name: categories.name,
                nameAr: categories.nameAr,
                nameFr: categories.nameFr,
                status: categories.status,
            },
            restaurant: {
                id: restaurants.id,
                name: restaurants.name,
                nameAr: restaurants.nameAr,
                nameFr: restaurants.nameFr,
                status: restaurants.status,
            },
        })
        .from(subcategories)
        .leftJoin(categories, eq(subcategories.categoryId, categories.id))
        .leftJoin(restaurants, eq(subcategories.restaurantId, restaurants.id))
        .where(activeSubcategoryCondition);

    return SuccessResponse(res, { message: "Get all subcategories success", data: allSubcategories });
};

export const getSubcategoryById = async (req: Request, res: Response) => {
    const { id } = req.params;

    const subcategory = await db
        .select({
            id: subcategories.id,
            name: subcategories.name,
            nameAr: subcategories.nameAr,
            nameFr: subcategories.nameFr,
            image: subcategories.image,
            categoryId: subcategories.categoryId,
            restaurantId: subcategories.restaurantId,
            priority: subcategories.priority,
            status: subcategories.status,
            createdAt: subcategories.createdAt,
            updatedAt: subcategories.updatedAt,
            category: {
                id: categories.id,
                name: categories.name,
                nameAr: categories.nameAr,
                nameFr: categories.nameFr,
                status: categories.status,
            },
            restaurant: {
                id: restaurants.id,
                name: restaurants.name,
                nameAr: restaurants.nameAr,
                nameFr: restaurants.nameFr,
                status: restaurants.status,
            },
        })
        .from(subcategories)
        .leftJoin(categories, eq(subcategories.categoryId, categories.id))
        .leftJoin(restaurants, eq(subcategories.restaurantId, restaurants.id))
        .where(and(eq(subcategories.id, id), activeSubcategoryCondition))
        .limit(1);

    if (!subcategory[0]) {
        throw new NotFound("Subcategory not found");
    }

    return SuccessResponse(res, { message: "Get subcategory by id success", data: subcategory[0] });
};

export const updateSubcategory = async (req: Request, res: Response) => {
    const { id } = req.params;
    const { name, nameAr, nameFr, image, categoryId, priority, status, restaurantId } = req.body;

    const existingSubcategory = await db
        .select()
        .from(subcategories)
        .where(and(eq(subcategories.id, id), activeSubcategoryCondition))
        .limit(1);

    if (!existingSubcategory[0]) {
        throw new NotFound("Subcategory not found");
    }

    // Check if category exists if categoryId is provided
    if (categoryId) {
        const existingCategory = await db
            .select()
            .from(categories)
            .where(eq(categories.id, categoryId))
            .limit(1);

        if (!existingCategory[0]) {
            throw new BadRequest("Category not found");
        }
    }
    // Check if restaurant exists if restaurantId is provided
    if (restaurantId) {
        const existingRestaurant = await db
            .select()
            .from(restaurants)
            .where(eq(restaurants.id, restaurantId))
            .limit(1);

        if (!existingRestaurant[0]) {
            throw new BadRequest("Restaurant not found");
        }
    }

    const updateData: any = {
        updatedAt: new Date(),
    };

    if (name !== undefined) updateData.name = name;
    if (nameAr !== undefined) updateData.nameAr = nameAr;
    if (nameFr !== undefined) updateData.nameFr = nameFr;
    if (image !== undefined) updateData.image = image;
    if (categoryId !== undefined) updateData.categoryId = categoryId;
    if (priority !== undefined) updateData.priority = priority;
    if (status !== undefined) updateData.status = status;
    if (restaurantId !== undefined) updateData.restaurantId = restaurantId;
    if (Object.keys(updateData).length === 1) {
        throw new BadRequest("No data to update");
    }

    await db.update(subcategories).set(updateData).where(eq(subcategories.id, id));

    return SuccessResponse(res, { message: "Update subcategory success" });
};

export const deleteSubcategory = async (req: Request, res: Response) => {
    const { id } = req.params;

    const existingSubcategory = await db
        .select()
        .from(subcategories)
        .where(and(eq(subcategories.id, id), activeSubcategoryCondition))
        .limit(1);

    if (!existingSubcategory[0]) {
        throw new NotFound("Subcategory not found");
    }

    await db.delete(subcategories).where(eq(subcategories.id, id));

    return SuccessResponse(res, { message: "Delete subcategory success" });
};

export const getallcategory=async(req:Request,res:Response)=>{
    const allCategories = await db
        .select({
            id: categories.id,
            name: categories.name,
        })
        .from(categories)
        .where(and(eq(categories.status, "active"), activeCategoryCondition));
    const allrestaurnat=await db
        .select({
            id: restaurants.id,
            name: restaurants.name,
        })
        .from(restaurants)
        .where(eq(restaurants.status, "active"));
    return SuccessResponse(res, { message: "Get all categories success", data: { categories: allCategories, restaurants: allrestaurnat } });
}