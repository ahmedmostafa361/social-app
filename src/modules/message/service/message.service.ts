import type { Types } from "mongoose";
import { inject, injectable } from "tsyringe";
import { runInTransaction } from "../../../lib/db/transaction.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import { buildCursorPage, type CursorPage } from "../../../lib/utils/cursor.js";
import { pairKeyOf } from "../../../lib/utils/pair-key.js";
import type { FriendListRepository } from "../../friend/repository/friend-list.repository.js";
import { userNotFound } from "../../user/errors.js";
import type { UserRepository } from "../../user/repository/user.repository.js";
import type { AccessService } from "../../user/service/access.service.js";
import type { ConversationsDto, HistoryDto, SendMessageDto } from "../dto/message.dto.js";
import { cannotMessageSelf, clientMessageIdConflict } from "../errors.js";
import type { ConversationView, MessageView, SendResult } from "../interface/message.interface.js";
import { lastMessageOf, type ConversationRepository } from "../repository/conversation.repository.js";
import type { MessageRepository, MessageRow } from "../repository/message.repository.js";

const isDuplicateKey = (error: unknown): boolean =>
    typeof error === "object" && error !== null && "code" in error && error.code === 11000;

const toView = (row: MessageRow): MessageView => ({
    _id: row._id,
    senderId: row.senderId,
    receiverId: row.receiverId,
    content: row.content,
    clientMessageId: row.clientMessageId ?? null,
    readAt: row.readAt ?? null,
    createdAt: row.createdAt,
});

@injectable()
export class MessageService {
    constructor(
        @inject(TOKENS.repositories.Message) private readonly messages: MessageRepository,
        @inject(TOKENS.repositories.Conversation) private readonly summaries: ConversationRepository,
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.repositories.FriendList) private readonly friendLists: FriendListRepository,
        @inject(TOKENS.services.Access) private readonly access: AccessService
    ) {}

    private async assertCanTalk(me: string, other: string): Promise<void> {
        if (me === other) throw cannotMessageSelf();
        const [active] = await this.users.findActiveIds([other]);
        if (!active) throw userNotFound();
        await this.access.assertNotBlocked(me, other);
    }

    async send(senderId: string, dto: SendMessageDto): Promise<SendResult> {
        const { receiverId } = dto;
        await this.assertCanTalk(senderId, receiverId);

        const pairKey = pairKeyOf(senderId, receiverId);
        await this.summaries.ensure(pairKey, [senderId, receiverId]);

        let created: MessageRow;
        try {
            created = await runInTransaction(async (session) => {
                const message = await this.messages.insert(
                    { senderId, receiverId, content: dto.content, clientMessageId: dto.clientMessageId },
                    session
                );
                await this.summaries.touch(pairKey, lastMessageOf(message), session);
                return message;
            });
        } catch (error) {
            if (!dto.clientMessageId || !isDuplicateKey(error)) throw error;
            const existing = await this.messages.findByClientId(senderId, dto.clientMessageId);
            if (!existing) throw error;
            if (String(existing.receiverId) !== receiverId) throw clientMessageIdConflict();
            return { message: toView(existing), duplicate: true };
        }

        const blocked = this.access.blockError(await this.access.blockDirection(senderId, receiverId));
        if (blocked) {
            await this.undoSend(created);
            throw blocked;
        }

        return { message: toView(created), duplicate: false };
    }

    private async undoSend(message: MessageRow): Promise<void> {
        await runInTransaction(async (session) => {
            await this.messages.deleteById(message._id, session);
            const latest = await this.messages.findLatest(message.pairKey, session);
            await this.summaries.refreshLast(message.pairKey, latest ? lastMessageOf(latest) : null, session);
        });
    }

    async history(viewerId: string, dto: HistoryDto): Promise<CursorPage<MessageView>> {
        await this.assertCanTalk(viewerId, dto.withUserId);
        const rows = await this.messages.listByPair(pairKeyOf(viewerId, dto.withUserId), dto.cursor, dto.limit);
        const page = buildCursorPage(rows, dto.limit);
        return { ...page, items: page.items.map(toView) };
    }

    async conversations(viewerId: string, dto: ConversationsDto): Promise<CursorPage<ConversationView>> {
        const blocked = await this.access.blockedIdsFor(viewerId);
        const rows = await this.summaries.listForUser(viewerId, blocked, dto.cursor, dto.limit);
        const page = buildCursorPage(rows, dto.limit, (row) => row.lastMessageAt);
        const unread = await this.messages.unreadCounts(
            viewerId,
            page.items.map((row) => row.pairKey)
        );

        return {
            ...page,
            items: page.items.map((row) => ({
                _id: row._id,
                partnerId: row.participants.find((id) => String(id) !== viewerId) as Types.ObjectId,
                lastMessage: row.lastMessage,
                unreadCount: unread.get(row.pairKey) ?? 0,
                lastMessageAt: row.lastMessageAt,
            })),
        };
    }

    async markRead(viewerId: string, withUserId: string): Promise<number> {
        await this.assertCanTalk(viewerId, withUserId);
        return this.messages.markRead(pairKeyOf(viewerId, withUserId), viewerId);
    }

    async presenceAudience(userId: string): Promise<string[]> {
        const [friends, blocked] = await Promise.all([
            this.friendLists.findFriendIds(userId),
            this.access.blockedIdsFor(userId),
        ]);
        const hidden = new Set(blocked.map(String));
        return friends.map(String).filter((id) => !hidden.has(id));
    }
}
