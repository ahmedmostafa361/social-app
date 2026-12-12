export const postTypeDefs = /* GraphQL */ `
    enum PostVisibility {
        PUBLIC
        FOLLOWERS
        ONLY_ME
    }

    type Attachment {
        id: ID!
        "Signed URL, valid for at least 1 hour"
        url: String
        type: MediaKind!
        mimeType: String!
        size: Int!
    }

    type Post {
        id: ID!
        content: String!
        attachments: [Attachment!]!
        visibility: PostVisibility!
        allowsComments: Boolean!
        commentsCount: Int!
        reactionsCount: Int!
        author: PublicUser!
        isOwner: Boolean!
        isEdited: Boolean!
        editedAt: DateTime
        createdAt: DateTime!
        updatedAt: DateTime!
    }

    type PostPage {
        items: [Post!]!
        pageInfo: PageInfo!
    }

    type PostCursorPage {
        items: [Post!]!
        nextCursor: String
        hasNextPage: Boolean!
    }

    input CreatePostInput {
        content: String!
        visibility: PostVisibility = PUBLIC
        allowsComments: Boolean = true
    }

    input UpdatePostInput {
        content: String
        visibility: PostVisibility
        allowsComments: Boolean
    }

    extend type Query {
        post(id: ID!): Post
        "Requires auth. Cursor-based, newest first"
        feed(cursor: String, limit: Int = 20): PostCursorPage
        userPosts(userId: ID!, page: Int = 1, limit: Int = 20): PostPage
        "Requires auth"
        myPosts(page: Int = 1, limit: Int = 20): PostPage
    }

    extend type Mutation {
        "Requires auth. Text only: attachments stay on REST. Shares the create-post rate limit with REST"
        createPost(input: CreatePostInput!): Post!
        "Requires auth"
        updatePost(id: ID!, input: UpdatePostInput!): Post!
        "Requires auth"
        deletePost(id: ID!): Boolean!
    }
`;
