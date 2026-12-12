export const messageTypeDefs = /* GraphQL */ `
    type Message {
        id: ID!
        content: String!
        createdAt: DateTime!
        readAt: DateTime
        clientMessageId: String
        isMine: Boolean!
        "null when the account is no longer active"
        sender: PublicUser
        "null when the account is no longer active"
        receiver: PublicUser
    }

    type LastMessage {
        id: ID!
        content: String!
        createdAt: DateTime!
        isMine: Boolean!
    }

    type Conversation {
        "The partner's user id (one conversation per pair)"
        id: ID!
        "null when the account is no longer active"
        partner: PublicUser
        lastMessage: LastMessage!
        unreadCount: Int!
        updatedAt: DateTime!
    }

    type MessageCursorPage {
        items: [Message!]!
        nextCursor: String
        hasNextPage: Boolean!
    }

    type ConversationCursorPage {
        items: [Conversation!]!
        nextCursor: String
        hasNextPage: Boolean!
    }

    extend type Query {
        "Requires auth. Cursor-based, newest first"
        messages(withUserId: ID!, cursor: String, limit: Int = 30): MessageCursorPage
        "Requires auth. Cursor-based, most recent activity first"
        conversations(cursor: String, limit: Int = 20): ConversationCursorPage
    }

    extend type Mutation {
        "Requires auth. Marks the messages received from this user as read and returns how many were marked"
        markConversationRead(withUserId: ID!): Int!
    }
`;
