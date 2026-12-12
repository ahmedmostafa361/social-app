import { container, instanceCachingFactory, type DependencyContainer } from "tsyringe";
import { GraphQLContextFactory } from "../../graphql/context.js";
import { AuthController } from "../../modules/auth/controller/auth.controller.js";
import { OtpRepository } from "../../modules/auth/repository/otp.repository.js";
import { SessionRepository } from "../../modules/auth/repository/session.repository.js";
import { SessionService } from "../../modules/auth/service/session.service.js";
import { AuthService } from "../../modules/auth/service/auth.service.js";
import { LoginLockService } from "../../modules/auth/service/login-lock.service.js";
import { OtpService } from "../../modules/auth/service/otp.service.js";
import { TokenService } from "../../modules/auth/service/token.service.js";
import { BlockController } from "../../modules/block/controller/block.controller.js";
import { BlockRepository } from "../../modules/block/repository/block.repository.js";
import { BlockService } from "../../modules/block/service/block.service.js";
import { FriendController } from "../../modules/friend/controller/friend.controller.js";
import { FriendListRepository } from "../../modules/friend/repository/friend-list.repository.js";
import { FriendRequestRepository } from "../../modules/friend/repository/friend-request.repository.js";
import { FriendService } from "../../modules/friend/service/friend.service.js";
import { CommentController } from "../../modules/comment/controller/comment.controller.js";
import { CommentRepository } from "../../modules/comment/repository/comment.repository.js";
import { CommentService } from "../../modules/comment/service/comment.service.js";
import { ChatGateway } from "../../modules/message/gateway/chat.gateway.js";
import { ConversationRepository } from "../../modules/message/repository/conversation.repository.js";
import { MessageRepository } from "../../modules/message/repository/message.repository.js";
import { MessageService } from "../../modules/message/service/message.service.js";
import { NotificationController } from "../../modules/notification/controller/notification.controller.js";
import { NotificationRepository } from "../../modules/notification/repository/notification.repository.js";
import { NotificationService } from "../../modules/notification/service/notification.service.js";
import { PushService } from "../../modules/notification/service/push.service.js";
import { PostController } from "../../modules/post/controller/post.controller.js";
import { PostRepository } from "../../modules/post/repository/post.repository.js";
import { FeedService } from "../../modules/post/service/feed.service.js";
import { PostService } from "../../modules/post/service/post.service.js";
import { UserController } from "../../modules/user/controller/user.controller.js";
import { UserMapper } from "../../modules/user/mapper/user.mapper.js";
import { FollowRepository } from "../../modules/user/repository/follow.repository.js";
import { UserRepository } from "../../modules/user/repository/user.repository.js";
import { AccessService } from "../../modules/user/service/access.service.js";
import { DeviceService } from "../../modules/user/service/device.service.js";
import { FollowService } from "../../modules/user/service/follow.service.js";
import { ProfilePictureService } from "../../modules/user/service/profile-picture.service.js";
import { UserService } from "../../modules/user/service/user.service.js";
import { GoogleIdTokenVerifier } from "../../pkg/auth/google.js";
import type { ICacheProvider } from "../../pkg/cache/cache.interface.js";
import { RedisCacheProvider } from "../../pkg/cache/redis.js";
import { UpstashCacheProvider } from "../../pkg/cache/upstash.js";
import { S3CloudProvider } from "../../pkg/cloud/s3.cloud.js";
import { MailjetProvider } from "../../pkg/email/mailjet.js";
import type { MailProvider } from "../../pkg/email/mail.interface.js";
import { NodemailerProvider } from "../../pkg/email/nodemailer.js";
import { logger } from "../../pkg/logger/logger.js";
import { FirebaseProvider } from "../../pkg/notification/firebase.js";
import { NoopNotificationProvider } from "../../pkg/notification/noop.js";
import type { INotificationProvider } from "../../pkg/notification/notification.interface.js";
import { ResponseCache } from "../cache/response-cache.js";
import { env } from "../config/env.js";
import { EmailService } from "../email/email.service.js";
import { MediaService } from "../media/media.service.js";
import { AuthGuard } from "../middleware/auth.guard.js";
import { RateLimiter } from "../middleware/rate-limit.js";
import { BackgroundRunner } from "../utils/background.js";
import { TOKENS } from "./tokens.js";

const createCacheProvider = (): ICacheProvider => {
    if (env.redis.upstashUrl && env.redis.upstashToken) {
        return new UpstashCacheProvider({
            url: env.redis.upstashUrl,
            token: env.redis.upstashToken,
            keyPrefix: env.redis.keyPrefix,
        });
    }

    return new RedisCacheProvider({
        host: env.redis.host,
        port: env.redis.port,
        password: env.redis.password,
        keyPrefix: env.redis.keyPrefix,
    });
};

const createMailProvider = (): MailProvider => {
    if (env.mail.provider === "mailjet") {
        return new MailjetProvider({
            apiKey: env.mail.mailjetApiKey ?? "",
            apiSecret: env.mail.mailjetSecretKey ?? "",
            fromEmail: env.mail.mailjetFromEmail ?? "",
            fromName: env.mail.fromName,
        });
    }

    return new NodemailerProvider({
        host: env.mail.host,
        port: env.mail.port,
        secure: env.mail.secure,
        user: env.mail.user ?? "",
        pass: env.mail.pass ?? "",
        fromName: env.mail.fromName,
    });
};

const createNotificationProvider = (): INotificationProvider => {
    if (!env.firebase) return new NoopNotificationProvider();
    try {
        return new FirebaseProvider(env.firebase);
    } catch (error) {
        logger.error("Firebase initialization failed, push notifications are disabled", {
            error: error instanceof Error ? error.message : String(error),
        });
        return new NoopNotificationProvider();
    }
};

export function registerDependencies(c: DependencyContainer = container): DependencyContainer {
    c.register(TOKENS.providers.Cloud, {
        useFactory: instanceCachingFactory(
            () =>
                new S3CloudProvider({
                    region: env.s3.region,
                    bucket: env.s3.bucket,
                    accessKeyId: env.s3.accessKeyId,
                    secretAccessKey: env.s3.secretAccessKey,
                    endpoint: env.s3.endpoint,
                })
        ),
    });
    c.register(TOKENS.providers.Cache, { useFactory: instanceCachingFactory(createCacheProvider) });
    c.register(TOKENS.providers.Mail, { useFactory: instanceCachingFactory(createMailProvider) });
    c.register(TOKENS.providers.Notification, { useFactory: instanceCachingFactory(createNotificationProvider) });
    c.register(TOKENS.providers.GoogleVerifier, {
        useFactory: instanceCachingFactory(() => new GoogleIdTokenVerifier(env.google.clientId)),
    });

    c.registerSingleton(TOKENS.repositories.User, UserRepository);
    c.registerSingleton(TOKENS.repositories.Follow, FollowRepository);
    c.registerSingleton(TOKENS.repositories.Session, SessionRepository);
    c.registerSingleton(TOKENS.repositories.Otp, OtpRepository);
    c.registerSingleton(TOKENS.repositories.Post, PostRepository);
    c.registerSingleton(TOKENS.repositories.Comment, CommentRepository);
    c.registerSingleton(TOKENS.repositories.Notification, NotificationRepository);
    c.registerSingleton(TOKENS.repositories.Block, BlockRepository);
    c.registerSingleton(TOKENS.repositories.FriendRequest, FriendRequestRepository);
    c.registerSingleton(TOKENS.repositories.FriendList, FriendListRepository);
    c.registerSingleton(TOKENS.repositories.Message, MessageRepository);
    c.registerSingleton(TOKENS.repositories.Conversation, ConversationRepository);

    c.registerSingleton(TOKENS.utils.Background, BackgroundRunner);
    c.registerSingleton(TOKENS.utils.Email, EmailService);
    c.registerSingleton(TOKENS.utils.Media, MediaService);
    c.registerSingleton(TOKENS.utils.UserMapper, UserMapper);
    c.registerSingleton(TOKENS.utils.AuthGuard, AuthGuard);
    c.registerSingleton(TOKENS.utils.RateLimiter, RateLimiter);
    c.registerSingleton(TOKENS.utils.ResponseCache, ResponseCache);
    c.registerSingleton(TOKENS.utils.GraphQLContext, GraphQLContextFactory);

    c.registerSingleton(TOKENS.services.Auth, AuthService);
    c.registerSingleton(TOKENS.services.Token, TokenService);
    c.registerSingleton(TOKENS.services.Otp, OtpService);
    c.registerSingleton(TOKENS.services.LoginLock, LoginLockService);
    c.registerSingleton(TOKENS.services.User, UserService);
    c.registerSingleton(TOKENS.services.Follow, FollowService);
    c.registerSingleton(TOKENS.services.ProfilePicture, ProfilePictureService);
    c.registerSingleton(TOKENS.services.Post, PostService);
    c.registerSingleton(TOKENS.services.Feed, FeedService);
    c.registerSingleton(TOKENS.services.Comment, CommentService);
    c.registerSingleton(TOKENS.services.Push, PushService);
    c.registerSingleton(TOKENS.services.Session, SessionService);
    c.registerSingleton(TOKENS.services.Device, DeviceService);
    c.registerSingleton(TOKENS.services.Access, AccessService);
    c.registerSingleton(TOKENS.services.Notification, NotificationService);
    c.registerSingleton(TOKENS.services.Friend, FriendService);
    c.registerSingleton(TOKENS.services.Block, BlockService);
    c.registerSingleton(TOKENS.services.Message, MessageService);

    c.registerSingleton(TOKENS.controllers.Auth, AuthController);
    c.registerSingleton(TOKENS.controllers.User, UserController);
    c.registerSingleton(TOKENS.controllers.Post, PostController);
    c.registerSingleton(TOKENS.controllers.Comment, CommentController);
    c.registerSingleton(TOKENS.controllers.Notification, NotificationController);
    c.registerSingleton(TOKENS.controllers.Friend, FriendController);
    c.registerSingleton(TOKENS.controllers.Block, BlockController);
    c.registerSingleton(TOKENS.controllers.ChatGateway, ChatGateway);

    return c;
}
