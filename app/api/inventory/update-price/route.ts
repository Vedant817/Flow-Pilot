import { NextRequest, NextResponse } from "next/server";
import dbConnect from "@/lib/mongodb";
import { Inventory } from "@/models/Inventory";
import { AuthorizationError, requireCapability } from "@/lib/auth";
import { readJsonObject, RequestValidationError } from "@/lib/validation/request";

export async function PUT(request: NextRequest) {
    try {
        const authCtx = await requireCapability('tenant.pricing.write');
        const { productId, newPrice } = await readJsonObject(request, { maxBytes: 16_384 });
        
        if (!productId || newPrice === undefined || newPrice === null) {
            return NextResponse.json({
                error: "Missing required fields: productId and newPrice"
            }, { status: 400 });
        }
        const parsedPrice = Number(newPrice);
        if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
            return NextResponse.json({ error: "newPrice must be a positive number" }, { status: 400 });
        }
        if (parsedPrice > 1_000_000) {
            return NextResponse.json({ error: "newPrice exceeds maximum allowed value" }, { status: 400 });
        }

        await dbConnect();

        const product = await Inventory.findOne({ _id: String(productId), orgId: authCtx.orgId });
        if (!product) {
            return NextResponse.json({ error: "Product not found" }, { status: 404 });
        }

        const oldPrice = product.price;
        product.price = parsedPrice;
        await product.save();

        return NextResponse.json({
            message: "Price updated successfully",
            product: {
                id: product._id,
                name: product.name,
                oldPrice: oldPrice,
                newPrice: parsedPrice,
                priceChange: parsedPrice - oldPrice,
                priceChangePercent: ((parsedPrice - oldPrice) / oldPrice * 100).toFixed(2)
            }
        });

    } catch (error) {
        if (error instanceof AuthorizationError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        if (error instanceof RequestValidationError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        console.error("Error updating price:", error instanceof Error ? error.name : 'UnknownError');
        return NextResponse.json({ 
            error: "Failed to update price",
            details: error instanceof Error ? error.message : "Unknown error"
        }, { status: 500 });
    }
}