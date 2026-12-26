/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest, NextResponse } from "next/server";
import { Error as ErrorModel } from "@/models/Error";
import dbConnect from "@/lib/mongodb";
import { AuthorizationError, requireCapability, requirePermission, requireWorkspace } from "@/lib/auth";
import { readJsonObject, RequestValidationError } from "@/lib/validation/request";
import { CursorError, cursorFromRow, decodeCursor, filterHash, parseLimit, withKeyset } from "@/lib/pagination/cursor";

// GET - Fetch all errors
export async function GET(request: NextRequest) {
    try {
        const authCtx = await requireCapability('tenant.errors.read');
        await dbConnect();

        // Get query parameters for filtering and pagination
        const { searchParams } = new URL(request.url);
        const type = searchParams.get('type');
        const severity = searchParams.get('severity');
        const limit = parseLimit(searchParams.get('limit'), { default: 50, max: 100 });

        // Build filter object
        const filter: any = { orgId: authCtx.orgId };
        if (type && ['System', 'Customer'].includes(type)) {
            filter.type = type;
        }
        if (severity && ['low', 'medium', 'high', 'critical'].includes(severity.toLowerCase())) {
            filter.severity = severity.toLowerCase();
        }

        const sort = [{ field: 'timestamp', dir: -1 as const, type: 'date' as const }];
        const hash = filterHash({ filter, sort });
        const cursor = decodeCursor(searchParams.get('cursor'), hash);
        const pageFilter = withKeyset(filter, sort, cursor, -1);

        const [errorsPlus, totalCount] = await Promise.all([
            ErrorModel.find(pageFilter)
                .sort({ timestamp: -1, _id: -1 })
                .limit(limit + 1),
            ErrorModel.countDocuments(filter),
        ]);
        const errors = errorsPlus.slice(0, limit);
        const nextCursor = errorsPlus.length > limit && errors.length
            ? cursorFromRow(errors[errors.length - 1].toObject() as Record<string, any>, sort, hash)
            : null;

        return NextResponse.json({
            success: true,
            data: errors,
            pagination: {
                limit,
                totalCount,
                nextCursor,
                hasNextPage: nextCursor !== null,
            }
        });
    } catch (error) {
        if (error instanceof AuthorizationError) {
            return NextResponse.json({ success: false, error: error.message }, { status: error.status });
        }
        if (error instanceof CursorError) {
            return NextResponse.json({ success: false, error: error.message }, { status: error.status });
        }
        console.error("Error fetching errors:", error instanceof Error ? error.name : 'UnknownError');
        return NextResponse.json(
            {
                success: false,
                error: "Failed to fetch errors",
                message: error instanceof Error ? error.message : "Unknown error"
            },
            { status: 500 }
        );
    }
}

// POST - Add new error
export async function POST(request: NextRequest) {
    try {
        const authCtx = await requireWorkspace();
        await dbConnect();

        const body = await readJsonObject(request, { maxBytes: 16_384 });
        const { errorMessage, type, severity } = body;

        // Validation
        if (typeof errorMessage !== 'string' || typeof type !== 'string' || typeof severity !== 'string' || !errorMessage || !type || !severity) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Missing required fields",
                    message: "errorMessage, type, and severity are required"
                },
                { status: 400 }
            );
        }

        // Validate type
        const validTypes = ['System', 'Customer'];
        if (!validTypes.includes(type)) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Invalid error type",
                    message: "Type must be one of: System, Customer"
                },
                { status: 400 }
            );
        }

        // Validate severity
        const validSeverities = ['low', 'medium', 'high', 'critical'];
        if (!validSeverities.includes(severity.toLowerCase())) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Invalid severity level",
                    message: "Severity must be one of: low, medium, high, critical"
                },
                { status: 400 }
            );
        }

        // Validate error message length
        if (errorMessage.trim().length < 5) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Error message too short",
                    message: "Error message must be at least 5 characters long"
                },
                { status: 400 }
            );
        }

        if (errorMessage.trim().length > 2000) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Error message too long",
                    message: "Error message must be less than 2000 characters"
                },
                { status: 400 }
            );
        }

        // Create new error
        const newError = new ErrorModel({
            orgId: authCtx.orgId,
            errorMessage: errorMessage.trim(),
            type: type,
            severity: severity.toLowerCase(),
            timestamp: new Date(),
        } as any);

        const savedError = await newError.save();

        return NextResponse.json(
            {
                success: true,
                message: "Error logged successfully",
                data: savedError
            },
            { status: 201 }
        );

    } catch (error) {
        if (error instanceof AuthorizationError) {
            return NextResponse.json({ success: false, error: error.message }, { status: error.status });
        }
        if (error instanceof RequestValidationError) {
            return NextResponse.json({ success: false, error: error.message }, { status: error.status });
        }
        console.error("Error adding error log:", error instanceof Error ? error.name : 'UnknownError');

        // Handle mongoose validation errors
        if (error instanceof Error && error.name === 'ValidationError') {
            return NextResponse.json(
                {
                    success: false,
                    error: "Validation error",
                    message: error.message
                },
                { status: 400 }
            );
        }

        // Handle duplicate key errors
        if (error instanceof Error && 'code' in (error as unknown as Record<string, unknown>) && (error as unknown as { code: number }).code === 11000) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Duplicate entry",
                    message: "This error entry already exists"
                },
                { status: 409 }
            );
        }

        return NextResponse.json(
            {
                success: false,
                error: "Failed to log error",
                message: error instanceof Error ? error.message : "Unknown error"
            },
            { status: 500 }
        );
    }
}

// DELETE - Clear errors (optional utility endpoint)
export async function DELETE(request: NextRequest) {
    try {
        const authCtx = await requirePermission('admin:operate');
        await dbConnect();

        const { searchParams } = new URL(request.url);
        const confirmDelete = searchParams.get('confirm');
        const type = searchParams.get('type');
        const severity = searchParams.get('severity');
        const olderThan = searchParams.get('olderThan'); // days

        if (confirmDelete !== 'true') {
            return NextResponse.json(
                {
                    success: false,
                    error: "Confirmation required",
                    message: "Add ?confirm=true to confirm deletion"
                },
                { status: 400 }
            );
        }

        // Build filter for deletion
        const filter: any = { orgId: authCtx.orgId };
        if (type && ['System', 'Customer'].includes(type)) {
            filter.type = type;
        }
        if (severity && ['low', 'medium', 'high', 'critical'].includes(severity.toLowerCase())) {
            filter.severity = severity.toLowerCase();
        }
        if (olderThan) {
            const days = parseInt(olderThan);
            if (!isNaN(days) && days > 0) {
                const cutoffDate = new Date();
                cutoffDate.setDate(cutoffDate.getDate() - days);
                filter.timestamp = { $lt: cutoffDate };
            }
        }

        const result = await ErrorModel.deleteMany(filter);

        return NextResponse.json(
            {
                success: true,
                message: `Successfully deleted ${result.deletedCount} error(s)`,
                deletedCount: result.deletedCount
            }
        );

    } catch (error: unknown) {
        if (error instanceof AuthorizationError) {
            return NextResponse.json({ success: false, error: error.message }, { status: error.status });
        }
        console.error("Error deleting errors:", error instanceof Error ? error.name : 'UnknownError');

        const errorMessage = error instanceof Error
            ? error.message
            : typeof error === "string"
                ? error
                : "Unknown error";

        return NextResponse.json(
            {
                success: false,
                error: "Failed to delete errors",
                message: errorMessage
            },
            { status: 500 }
        );
    }
}