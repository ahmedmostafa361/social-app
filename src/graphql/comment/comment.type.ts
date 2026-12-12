export const commentTypeDefs = /* GraphQL */ `
    enum CommentSort {
        NEWEST
        OLDEST
    }

    type CommentAttachment {
        id: ID!
        "Signed URL, valid for at least 1 hour"
        url: String
        type: MediaKind!
        mimeType: String!
        size: Int!
    }

    type Comment {
        id: ID!
        postId: ID!
        "null for a top-level comment"
        parentId: ID
        content: String!
        attachment: CommentAttachment
        "null when the author is no longer active"
        author: PublicUser
        "null for a top-level comment, or when the replied-to user is hidden by a block"
        replyTo: PublicUser
        repliesCount: Int!
        "The first replies, oldest first (max 10). Always empty on a reply"
        replies(limit: Int = 3): [Comment!]!
        isOwner: Boolean!
        canDelete: Boolean!
        isEdited: Boolean!
        editedAt: DateTime
        createdAt: DateTime!
        updatedAt: DateTime!
    }

    type CommentPage {
        items: [Comment!]!
        pageInfo: PageInfo!
    }

    input CreateCommentInput {
        postId: ID!
        content: String!
        "Reply to this comment. A reply to a reply attaches to its top-level comment"
        parentId: ID
    }

    input UpdateCommentInput {
        content: String
        removeAttachment: Boolean
    }

    extend type Query {
        "Top-level comments only"
        comments(postId: ID!, page: Int = 1, limit: Int = 20, sort: CommentSort = NEWEST): CommentPage
        "Replies of a top-level comment, oldest first"
        replies(commentId: ID!, page: Int = 1, limit: Int = 20): CommentPage
        comment(id: ID!): Comment
    }

    extend type Mutation {
        "Requires auth. Shares the create-comment rate limit with REST"
        createComment(input: CreateCommentInput!): Comment!
        "Requires auth. Only the author"
        updateComment(id: ID!, input: UpdateCommentInput!): Comment!
        "Requires auth. The author or the post owner. Deleting a top-level comment deletes its replies"
        deleteComment(id: ID!): Boolean!
    }
`;
