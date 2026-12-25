import { NextRequest, NextResponse } from "next/server";
import { Feedback } from "@/models/Feedback";
import dbConnect from "@/lib/mongodb";
import { AuthorizationError, requireCapability } from "@/lib/auth";
import { readJsonObject, RequestValidationError } from "@/lib/validation/request";
import { CursorError, cursorFromRow, decodeCursor, filterHash, parseLimit, withKeyset } from "@/lib/pagination/cursor";

export async function GET(request: NextRequest) {
    try {
        const authCtx = await requireCapability('tenant.feedback.read');
        await dbConnect();
        const limit = parseLimit(request.nextUrl.searchParams.get('limit'), { default: 500, max: 500 });
        const sort = [{ field: 'createdAt', dir: -1 as const, type: 'date' as const }];
        const filter = { orgId: authCtx.orgId };
        const hash = filterHash({ filter, sort });
        const cursor = decodeCursor(request.nextUrl.searchParams.get('cursor'), hash);
        const pageFilter = withKeyset(filter, sort, cursor, -1);
        const feedbackPlus = await Feedback.find(pageFilter).sort({ createdAt: -1, _id: -1 }).limit(limit + 1);
        const feedback = feedbackPlus.slice(0, limit);
        const nextCursor = feedbackPlus.length > limit && feedback.length
            ? cursorFromRow(feedback[feedback.length - 1].toObject() as unknown as Record<string, unknown>, sort, hash)
            : null;
        return NextResponse.json({
            success: true,
            data: feedback,
            count: feedback.length,
            nextCursor,
        });
    } catch (error) {
        if (error instanceof AuthorizationError) {
            return NextResponse.json({ success: false, error: error.message }, { status: error.status });
        }
        if (error instanceof CursorError) {
            return NextResponse.json({ success: false, error: error.message }, { status: error.status });
        }
        console.error("Error fetching feedback:", error instanceof Error ? error.name : 'UnknownError');
        return NextResponse.json(
            { 
                success: false, 
                error: "Failed to fetch feedback",
                message: error instanceof Error ? error.message : "Unknown error"
            }, 
            { status: 500 }
        );
    }
}

export async function POST(request: NextRequest) {
    try {
        const authCtx = await requireCapability('tenant.feedback.write');
        await dbConnect();

        const body = await readJsonObject(request, { maxBytes: 32_768 });
        const { email, review, type } = body;

        if (!email || !review || !type) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Missing required fields",
                    message: "Email, review, and type are required"
                },
                { status: 400 }
            );
        }

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email)) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Invalid email format",
                    message: "Please provide a valid email address"
                },
                { status: 400 }
            );
        }

        const validTypes = ['good', 'bad', 'neutral'];
        if (!validTypes.includes(type.toLowerCase())) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Invalid feedback type",
                    message: "Type must be one of: good, bad, neutral"
                },
                { status: 400 }
            );
        }

        if (review.trim().length < 5) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Review too short",
                    message: "Review must be at least 5 characters long"
                },
                { status: 400 }
            );
        }

        if (review.trim().length > 1000) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Review too long",
                    message: "Review must be less than 1000 characters"
                },
                { status: 400 }
            );
        }

        const newFeedback = new Feedback({
            orgId: authCtx.orgId,
            email: email.trim().toLowerCase(),
            review: review.trim(),
            type: type.toLowerCase(),
            createdAt: new Date(),
        });

        const savedFeedback = await newFeedback.save();

        return NextResponse.json(
            {
                success: true,
                message: "Feedback added successfully",
                data: savedFeedback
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
        console.error("Error adding feedback:", error instanceof Error ? error.name : 'UnknownError');
        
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

        if (error instanceof Error && 'code' in error && error.code === 11000) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Duplicate entry",
                    message: "This feedback entry already exists"
                },
                { status: 409 }
            );
        }

        return NextResponse.json(
            {
                success: false,
                error: "Failed to add feedback",
                message: error instanceof Error ? error.message : "Unknown error"
            },
            { status: 500 }
        );
    }
}