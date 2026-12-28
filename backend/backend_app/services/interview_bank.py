"""High-frequency interview question banks and online question pool.

Single source of truth for:
- Drill general questions (local high-frequency bank + public web question pool)
- Drill Skip (instant general / online question, never repeating within a session)
- Formal interview offline fallback banks (via ``interviews.py``)
- Offline fallback inside ``ai_bridge._drill_bank_question``

The online pool combines:
1. Classic public web interview questions compiled from well-known open collections
   (0voice 大厂高频面试题精选, reverse-interview, classic behavioral sets).
2. A disk-cached pool refreshed in a background thread from public interview
   repositories (jsDelivr CDN + mirrors). Every network read has a hard short timeout
   and NEVER blocks question delivery.
"""

from __future__ import annotations

import json
import logging
import random
import re
import threading
import time
from pathlib import Path

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# 1. High-frequency built-in banks (concrete, most-asked interview questions)
#    difficulty uses junior / mid / senior so it works for both Drill and Interview.
# ---------------------------------------------------------------------------

def _q(text: str, category: str = "behavioral", difficulty: str = "mid") -> dict[str, str]:
    return {"text": text, "category": category, "difficulty": difficulty}


# --- 中文：行为面与 HR 面最常问 ------------------------------------------------
_BEHAVIORAL_ZH = [
    "请用两到三分钟做一个自我介绍，重点突出和你应聘岗位最相关的经历与优势。",
    "你为什么觉得自己适合这个岗位？请结合你的经历具体说说你的核心优势。",
    "你最大的缺点是什么？它曾经给你带来过什么影响，你是怎么改进的？",
    "你离开上一家公司的原因是什么？当时有没有更理想的选择？",
    "你未来三到五年的职业规划是什么？希望在哪个方向持续深耕？",
    "你为什么要应聘我们公司？对我们公司和这个行业了解多少？",
    "请讲一个你最有成就感的项目，你在其中具体做了什么，取得了什么可量化的结果？",
    "描述一次你遇到的最大的工作挫折或失败。你当时是怎么处理的，后来学到了什么？",
    "讲一次你和同事或上级发生严重意见分歧的经历。你是怎么沟通的，最后怎么解决的？",
    "当你的方案和团队成员的偏好冲突时，你通常会怎么平衡个人判断与团队共识？",
    "描述一次你在时间紧、任务重、资源有限的情况下按时交付的经历。你是如何取舍的？",
    "如果你同时接到多个紧急任务，而截止时间都很近，你会怎么安排优先级？",
    "请分享一次你主动发现问题并推动改变的经历，即使这件事不在你的职责范围内。",
    "你有没有带过新人或指导过同事？你是怎么帮助他们快速上手的？",
    "讲一次你收到严厉批评或负面反馈的经历。你当时的反应是什么，后来做了什么调整？",
    "你平时是怎么学习新知识或新技术的？请举一个最近实际应用的例子。",
    "如果让你向一个完全不懂技术的面试官介绍你最熟悉的领域，你会怎么讲？",
    "你觉得自己最大的三个优点是什么？各用一件具体的事来证明。",
    "你期望的薪资是多少？这个数字是怎么来的？",
    "你对加班怎么看？如果项目真的需要连续赶工，你会怎么处理？",
    "你还面了哪些公司或岗位？目前手上有其他 offer 吗？你会怎么选择？",
    "如果入职后发现实际工作内容和面试时预期的不太一样，你会怎么办？",
    "你如何看待频繁变更的需求？讲一次需求反复改动时你是怎么应对的。",
    "讲一次你不得不拒绝别人请求（比如不合理需求或额外工作）的经历。你是怎么说的？",
    "当你对工作目标不清楚、老板又没给出明确指示时，你会怎么做？",
    "请描述一次你带领团队完成高难度目标的经历。你是怎么激励和协调大家的？",
    "你在团队里通常扮演什么角色？是主动推动者、协调者还是专注执行的人？为什么？",
    "如果团队里有一位能力很强但很难合作的同事，你会怎么与他相处？",
    "讲一次你为了达成结果而妥协或让步的经历。你坚守了什么底线？",
    "你做过最后悔的一个职业决定是什么？如果重来一次你会怎么做？",
    "如果你的直属上级做了一个你认为错误的决定，你会怎么做？",
    "当客户或合作方提出的要求明显不合理时，你会怎么处理？",
    "讲一次你需要在信息不充分的情况下快速做决策的经历。你依据什么做判断？",
    "你如何在保证工作质量的同时加快交付速度？请举一个具体例子。",
    "描述一次你接手一个完全陌生的任务，没有任何文档和交接，你是怎么搞定的？",
    "你平时怎么跟踪和复盘自己的工作成果？有没有用过什么方法或工具？",
    "请说一个你在压力下反而表现得更好的例子。",
    "如果你发现自己落后进度了，你会隐瞒还是主动暴露风险？你会具体怎么做？",
    "你有没有提出过被团队采纳、后来证明很正确的建议？",
    "你觉得一个好的上级应该是什么样的？你最喜欢和最不喜欢哪种管理风格？",
    "你如何处理工作和生活之间的平衡？",
    "如果我们录用了你，你觉得自己在前三个月面临的最大挑战会是什么？",
    "你还有什么问题想问我们的吗？",
    "你在上一家公司离职前做过哪些交接工作？",
    "讲一次你帮助团队走出低谷或扭转失败项目的经历。",
    "描述一次你需要说服别人接受一个他们原本不愿意接受的方案。",
    "你在工作中最看重的三个因素是什么？为什么？",
    "如果一个项目成功上线后没有任何人知道你的贡献，你会在意吗？为什么？",
    "请举一个你打破常规思维解决问题的例子。",
    "你怎么看待跳槽？你觉得自己近几年跳槽的频率合理吗？",
    "如果让你给三年前的自己提三条职业建议，你会说什么？",
    "作为{role}，你认为这个岗位最重要的三项核心能力是什么？你分别做到了什么程度？",
    "你在{role}方向上最拿得出手的一项本领是什么？用一个真实案例说明。",
    "如果你刚入职成为{role}，第一周和第一个月你会分别做哪些事情？",
]

# --- 中文：项目经验深挖高频 ---------------------------------------------------
_PROJECT_ZH = [
    "请挑一个你简历上最核心的项目，完整讲讲它的业务背景、目标和整体架构。",
    "在这个项目里，哪一部分是你独立负责的？你的代码或工作产出占比大概多少？",
    "项目推进过程中遇到的最大技术或业务难点是什么？你是怎么一步步解决的？",
    "这个项目里你做过最成功的一次技术或方案选型是什么？当时对比了哪些备选方案？",
    "项目上线后的实际效果如何？有没有具体的数据指标可以说明它的价值？",
    "如果让你现在重新做一遍这个项目，你会在哪些地方做得不一样？",
    "项目里有没有哪个模块如果现在让你重构，你会优先重构它？为什么？",
    "你们团队在这个项目里是怎么分工和协作的？你和其他角色的接口在哪里？",
    "项目中最关键的一个架构或流程设计是什么？为什么要这样设计而不是其他方案？",
    "讲一个这个项目里你踩过最深的坑。问题的根因是什么，后来怎么避免的？",
    "这个项目有没有遇到过性能瓶颈？你是用什么指标定位、用什么手段优化的？",
    "为了控制成本或时间，你在这个项目里主动砍掉了哪些需求或功能？",
    "你们是怎么保证这个项目交付质量的？有没有测试、评审或灰度机制？",
    "项目中有哪些外部依赖或第三方服务？如果它们挂了或者限流了会怎样？",
    "你在项目里做过的最有创新性的一个点是什么？它和行业常见做法有什么不同？",
    "这个项目里最难协调的一件事是什么？涉及哪些人，最后怎么推进落地的？",
    "项目开发周期是多久？中途有没有延期？延期的原因是什么？",
    "如果这个项目的数据量或并发量扩大十倍，最先出问题的会是哪里？",
    "项目里有没有用到缓存、消息队列或异步处理？用它们解决了什么问题，又带来了什么新问题？",
    "这个项目的核心数据模型或业务流程是怎么设计的？为什么这样设计？",
    "你在项目里写过最难排查的一段逻辑是什么？当时你是怎么调试定位的？",
    "项目交付之后，你从中沉淀了哪些可以复用到其他项目的方法或工具？",
    "讲一个你在{role}相关项目里亲自解决复杂问题的完整过程。",
    "你简历上这个项目名字里提到的核心技术，在实际业务中到底起了什么作用？如果去掉会怎样？",
    "在你们项目里，有没有一个你觉得做过度设计了的地方？",
]

# --- 中文：情景模拟与压力面高频 -----------------------------------------------
_SITUATIONAL_ZH = [
    "线上核心服务突然大面积报错，用户投诉不断，而你是第一响应人，前 15 分钟你会做什么？",
    "明天就要给客户演示了，今晚发现一个严重 bug 修不好，你会怎么处理？",
    "产品临上线前一天提出一个改动很大而且你觉得不合理的需求，你会怎么应对？",
    "你的同事突然离职，把他负责的核心模块丢给你，而你对这块完全不了解，你怎么办？",
    "客户坚持要你实现一个技术上几乎不可能按期完成的指标，你怎么沟通？",
    "上线后功能正常，但用户反馈体验变差了，你却没有收到任何报错告警，你会怎么排查？",
    "老板在群里公开质疑你的方案，但你觉得方案本身是对的，你接下来怎么处理？",
    "两个部门为了争资源互相推锅，你夹在中间，项目眼看要停摆，你怎么推动？",
    "如果你发现同事在汇报里把主要功劳说成是他自己的，你会怎么做？",
    "假设你接手了一个没人愿意维护、代码注释极少的历史遗留系统，第一步做什么？",
    "预算被砍了一半，原定计划必须调整，你会从哪几个方面重新规划？",
    "如果让你在三周内从零交付一个平时需要两个月的工作，你会怎么拆解风险？",
    "假设客户临时要求今晚就上线一个新功能，但测试团队还没测完，你会怎么决策和沟通？",
    "如果需求评审时业务部门和技术部门各执己见、会议陷入僵局，作为{role}你会怎么推动达成一致？",
    "上线第一天发现核心指标下跌了 20%，老板让你半小时内给出解释，你会怎么排查和汇报？",
    "假设你负责的项目预算被临时砍掉 30%，但交付日期不变，你会优先砍掉什么、保住什么？",
    "团队协作中，一位关键成员突然不配合交付，而项目下周就要验收，你会怎么处理？",
    "如果客户在现场验收时当众说「这不是我们要的东西」，你会怎么应对这个场面？",
    "假设你刚接手一个新团队，发现大家用的工具和方法都很混乱，你头两周会怎么做？",
    "如果线上出了一个影响面很大的故障，而你排查两小时仍没找到根因，你会继续死磕还是求助？具体怎么做？",
]

# --- 中文：通用技术与工程高频 -------------------------------------------------
_TECHNICAL_ZH = [
    "请解释一下进程和线程的区别，以及多线程编程中最需要注意的问题。",
    "什么是死锁？产生死锁的四个必要条件是什么？实际工作中怎么预防和排查死锁？",
    "请讲讲 TCP 三次握手和四次挥手的过程，为什么建立连接要三次、断开要四次？",
    "HTTP 和 HTTPS 的区别是什么？HTTPS 握手过程是怎么保证安全的？",
    "HTTP/1.1、HTTP/2 和 HTTP/3 各有什么核心改进？",
    "浏览器输入一个 URL 回车之后，到页面展示出来，中间发生了什么？",
    "GET 和 POST 的区别有哪些？除了语义还有什么实际差异？",
    "什么是幂等性？在设计支付、下单或重试接口时如何保证幂等？",
    "数据库索引的底层原理是什么？B+ 树相比 B 树、哈希索引各有什么优缺点？",
    "什么情况下数据库索引会失效？如何分析一条慢 SQL？",
    "数据库事务的 ACID 四大特性是什么？隔离级别有哪几种，分别解决什么问题？",
    "讲一讲数据库连接池的作用，以及连接池打满时可能的原因和排查思路。",
    "什么是缓存穿透、缓存击穿和缓存雪崩？分别怎么解决？",
    "缓存和数据库的数据一致性怎么保证？先删缓存还是先更新数据库？",
    "消息队列在项目里解决了什么问题？引入消息队列会带来哪些新的坑？",
    "如何防止消息队列重复消费和消息丢失？消费顺序怎么保证？",
    "什么是高并发、高可用、高性能？在你的理解里这三者分别怎么做？",
    "什么是微服务？微服务相比单体架构解决了什么问题，又引入了什么复杂度？",
    "服务之间的调用超时、重试、熔断、限流、降级分别是什么？怎么配合？",
    "什么是分布式锁？常见的实现方案有哪些，各自有什么坑？",
    "CAP 理论和 BASE 理论分别讲的是什么？对实际系统设计有什么指导意义？",
    "负载均衡有哪些常见策略？四层负载均衡和七层负载均衡有什么区别？",
    "说一说你对容器化（Docker）和 Kubernetes 的理解，它们解决了什么部署问题？",
    "你们平时怎么做版本控制？分支策略（如 Git Flow / Trunk Based）怎么选？",
    "代码合并时遇到冲突怎么处理？什么情况下会选用 rebase 而不是 merge？",
    "你写单元测试吗？什么样的代码值得测，怎么衡量测试写得够不够好？",
    "如何设计一套好的接口（API）？你会重点考虑命名、参数、错误码还是兼容性？",
    "什么是 RESTful API？它的核心约束是什么，实际项目里有哪些常见的偏离？",
    "用户认证和授权有什么区别？JWT、Session、OAuth2 分别适用于什么场景？",
    "常见的安全漏洞有哪些（如 SQL 注入、XSS、CSRF）？代码里怎么防？",
    "什么是面向对象编程？封装、继承、多态在实际代码中分别有什么好处？",
    "讲讲你对 SOLID 设计原则的理解，挑一两个你实际用过的原则举例。",
    "常见的设计模式有哪些？请举一个你在项目中真实用过的设计模式并说明为什么用它。",
    "什么是时间复杂度和空间复杂度？如果让你评估一段代码的效率，你会怎么看？",
    "哈希表的底层原理是什么？哈希冲突怎么解决？什么情况下性能会退化？",
    "数组和链表的区别是什么？各自适合什么场景？",
    "栈和队列有什么区别？各举一个实际应用它们解决问题的场景。",
    "深度优先搜索和广度优先搜索有什么区别？分别适合解决哪类问题？",
    "什么是动态规划？它的核心思想是什么？你在项目中用过类似的思路吗？",
    "线上系统 CPU 占用率突然飙到 100%，你会按什么步骤定位原因？",
    "线上服务内存持续上涨直到 OOM，你会怎么排查内存泄漏？",
    "接口响应时间突然从 50ms 变成 2s，没有报错日志，你会从哪里下手排查？",
    "怎么做全链路压测？压测指标里的 QPS、TPS、RT、P99 分别代表什么？",
    "你如何理解系统的可观测性？日志、指标、链路追踪分别解决什么问题？",
    "日志应该怎么打才既有利于排查问题又不会拖垮性能？",
    "你在开发中怎么保证代码可读性和可维护性？如何判断一段代码该不该抽象？",
    "为什么有些代码看起来很简单却不愿意加抽象？你怎么理解过度设计？",
    "如果让你设计一个秒杀或抢票系统，核心要防哪几个问题？",
    "如果让你设计一个短链接生成系统，你会怎么设计短码生成和存储？",
    "如果让你设计一个消息推送或通知系统，怎么做到不丢、不重、不打扰？",
    "如果让你设计一个分布式定时任务系统，如何保证任务不重复执行也不漏执行？",
    "你如何评估一项新技术是否值得引入项目？请说说你的判断框架。",
    "重构和重写有什么区别？什么时候应该选择重写而不是重构？",
    "你怎么理解技术债？你会怎么处理项目中不断积累的技术债？",
    "对{role}岗位来说，你认为日常工作中最需要掌握的三种核心技术是什么？为什么？",
    "结合你应聘的{role}方向，讲一个你解决过的最难的技术问题。",
]

# --- 中文：公开网络经典真题池（整理自 0voice 大厂高频面试题精选、牛客/掘金高频面经等公开合集） ---
_ONLINE_ZH = [
    ("请做一个三分钟的自我介绍，并说明为什么我们的岗位适合你。", "https://github.com/0voice/interview_internal_reference"),
    ("在大厂工作中，你如何理解“闭环思维”？举一个你做事有始有终的例子。", "https://github.com/0voice/interview_internal_reference"),
    ("如果leader给你安排了一个超出你当前能力范围的任务，你会怎么做？", "https://github.com/0voice/interview_internal_reference"),
    ("你如何看待“能者多劳”？如果做得多反而错得多，你怎么看？", "https://github.com/0voice/interview_internal_reference"),
    ("讲一下你在学校里或上一份工作中做过最困难的一件事，以及你是怎么克服的。", "https://github.com/0voice/interview_internal_reference"),
    ("如果你入职三个月后发现和团队格格不入，你会主动离开还是尝试改变？", "https://github.com/0voice/interview_internal_reference"),
    ("当领导问“你还有什么问题吗”，你认为最忌讳问什么？最加分的问题是什么？", "https://github.com/0voice/interview_internal_reference"),
    ("你平时用什么方式解压？上一段工作压力最大的时候是怎么熬过来的？", "https://github.com/0voice/interview_internal_reference"),
    ("请说出你在团队中最不可替代的一点，以及你最需要别人配合的一点。", "https://github.com/0voice/interview_internal_reference"),
    ("为什么选择来一线城市发展？未来有回老家或换城市发展的打算吗？", "https://github.com/0voice/interview_internal_reference"),
    ("如果给你一面白墙让你设计一个对产品有用的功能，你会怎么入手？", "https://github.com/0voice/interview_internal_reference"),
    ("讲一次你用数据说服别人的经历。如果数据不支持你的直觉，你会听数据还是听直觉？", "https://github.com/0voice/interview_internal_reference"),
    ("你怎么定义“把事情做成”？中间遇到资源不足时你会找资源还是降目标？", "https://github.com/0voice/interview_internal_reference"),
    ("如果隔壁组的同事质疑你做的功能没有价值，你怎么回应？", "https://github.com/0voice/interview_internal_reference"),
    ("你最近半年有没有坚持读过一本书或系统学过一门课？最大的收获是什么？", "https://github.com/0voice/interview_internal_reference"),
    ("给你一个从未接触过的业务线，让你一周之内摸清核心指标，你会怎么做？", "https://github.com/0voice/interview_internal_reference"),
    ("在敏捷开发中，你如何平衡“快速上线试错”和“把基础打扎实”？", "https://github.com/0voice/interview_internal_reference"),
    ("假如你的方案在评审会上被当场否决，你会当场争辩还是会后单独沟通？", "https://github.com/0voice/interview_internal_reference"),
    ("你觉得一个优秀的职场人最重要的底层素质是什么？你自己最欠缺哪一点？", "https://github.com/0voice/interview_internal_reference"),
    ("你在过去经历中学到的最昂贵的一个教训是什么？", "https://github.com/0voice/interview_internal_reference"),
    ("如果项目赚了钱但功劳不在你，或者项目黄了锅却要你背，你怎么看？", "https://github.com/0voice/interview_internal_reference"),
    ("怎样在两周内给一个每天使用的 App 找出三个值得优化的体验点？", "https://github.com/0voice/interview_internal_reference"),
    ("你对“颗粒度”“抓手”“赋能”这些互联网黑话怎么看？你觉得背后对应的实际问题是什么？", "https://github.com/0voice/interview_internal_reference"),
    ("如果你是一个 5 人小团队的负责人，你会怎么定目标、怎么分钱、怎么处理刺头？", "https://github.com/0voice/interview_internal_reference"),
    ("面试官让你“用一句话推销你自己”，你会怎么说？", "https://github.com/0voice/interview_internal_reference"),
    ("红黑树和平衡二叉搜索树有什么区别？为什么很多底层实现偏爱红黑树？", "https://github.com/0voice/interview_internal_reference"),
    ("HashMap 为什么容量总是 2 的幂？扩容时元素是怎么重新分布的？", "https://github.com/0voice/interview_internal_reference"),
    ("为什么单链表反转经常作为手写算法题？你能说出几种实现方法及边界条件吗？", "https://github.com/0voice/interview_internal_reference"),
    ("乐观锁和悲观锁的区别是什么？高并发扣库存场景下你会怎么选？", "https://github.com/0voice/interview_internal_reference"),
    ("数据库的 MVCC 是怎么工作的？它是怎么在不加锁的情况下解决读写冲突的？", "https://github.com/0voice/interview_internal_reference"),
    ("为什么范围查询会导致索引失效或者查询变慢？联合索引的最左前缀原则是什么？", "https://github.com/0voice/interview_internal_reference"),
    ("一条 SQL 语句在 MySQL 里从执行到返回结果，经历了哪些组件？", "https://github.com/0voice/interview_internal_reference"),
    ("Redis 常用的五种数据结构分别适合什么业务场景？", "https://github.com/0voice/interview_internal_reference"),
    ("Redis 是单线程的，为什么它的性能还能这么高？", "https://github.com/0voice/interview_internal_reference"),
    ("分库分表之后，跨库分页查询和分布式主键 ID 怎么解决？", "https://github.com/0voice/interview_internal_reference"),
    ("什么是布隆过滤器？它的误判率是怎么回事，能删除元素吗？", "https://github.com/0voice/interview_internal_reference"),
    ("什么是限流的令牌桶算法和漏桶算法？两者有什么区别？", "https://github.com/0voice/interview_internal_reference"),
    ("HTTPS 中的对称加密和非对称加密是怎么配合使用的？", "https://github.com/0voice/interview_internal_reference"),
    ("DNS 解析的过程是怎样的？浏览器本地 hosts、DNS 缓存分别起什么作用？", "https://github.com/0voice/interview_internal_reference"),
    ("从用户态到内核态的切换有哪些常见原因？为什么频繁切换会影响性能？", "https://github.com/0voice/interview_internal_reference"),
    ("虚拟内存和物理内存是什么关系？什么是内存分页和缺页中断？", "https://github.com/0voice/interview_internal_reference"),
    ("僵尸进程和孤儿进程分别是什么？父进程退出后子进程会怎样？", "https://github.com/0voice/interview_internal_reference"),
    ("I/O 多路复用里的 select、poll、epoll 有什么区别？", "https://github.com/0voice/interview_internal_reference"),
    ("什么是零拷贝（Zero Copy）？它为什么能提高文件传输性能？", "https://github.com/0voice/interview_internal_reference"),
    ("什么是一致性哈希？它解决了普通哈希取模在节点增减时的什么问题？", "https://github.com/0voice/interview_internal_reference"),
    ("Raft 协议是怎么选主和保证日志一致性的？用通俗的语言讲清楚。", "https://github.com/0voice/interview_internal_reference"),
    ("为什么分布式系统需要时钟同步？NTP 时钟回拨会带来什么问题？", "https://github.com/0voice/interview_internal_reference"),
    ("网关层应该承担哪些职责？鉴权、限流、路由放在网关层和业务层各有什么利弊？", "https://github.com/0voice/interview_internal_reference"),
    ("CDN 加速的原理是什么？静态资源更新后怎么保证用户拿到最新版本？", "https://github.com/0voice/interview_internal_reference"),
    ("什么是灰度发布、蓝绿部署和金丝雀发布？上线出问题怎么快速回滚？", "https://github.com/0voice/interview_internal_reference"),
    ("如果一个接口超时时间设为 3 秒，上游重试 3 次，会造成什么后果？怎么设计重试风暴防护？", "https://github.com/0voice/interview_internal_reference"),
]

# --- English: Behavioral & HR classics -----------------------------------------
_BEHAVIORAL_EN = [
    "Tell me about yourself, focusing on the experience most relevant to this role.",
    "Why are you interested in this position, and what makes you a strong fit?",
    "What do you consider your greatest professional strength? Give a concrete example.",
    "What is your biggest weakness, and what steps have you taken to improve it?",
    "Why did you leave your previous job, and what are you looking for next?",
    "Why do you want to work for our company specifically rather than a competitor?",
    "Where do you see yourself professionally in three to five years?",
    "Tell me about a time you faced a major professional setback. How did you recover?",
    "Describe a conflict you had with a manager or coworker and how you resolved it.",
    "Tell me about a project you are most proud of and your specific contribution to it.",
    "Give an example of a time you missed a deadline. What happened and what did you change?",
    "Tell me about a time you had to deliver results under extreme time pressure.",
    "Describe a situation where you had to juggle multiple competing priorities.",
    "Tell me about a time you took initiative without being asked.",
    "Give an example of a time you received critical feedback. How did you respond?",
    "Describe a mistake you made at work. How did you handle the consequences?",
    "Tell me about a time you had to persuade someone to see your point of view.",
    "Describe a time you disagreed with a company policy or decision. What did you do?",
    "Tell me about a time you helped a struggling teammate.",
    "How do you handle working with someone whose personality clashes with yours?",
    "Tell me about a time you had to learn a new skill very quickly to complete a project.",
    "What is your expected salary range, and how did you arrive at it?",
    "How do you feel about working overtime or under tight release cycles?",
    "Are you interviewing with other companies, and how are you comparing your options?",
    "What kind of work environment and management style bring out your best work?",
    "How do you handle ambiguous requirements when nobody gives you a clear brief?",
    "Tell me about a time you had to say no to a request from a stakeholder.",
    "Describe a time you led a team or initiative. What leadership approach did you use?",
    "Give an example of when you had to adapt to a sudden change in direction.",
    "Tell me about a time you simplified a complicated process.",
    "How do you prioritize quality versus speed when shipping work?",
    "Describe a time you had to make an important decision with incomplete information.",
    "What motivates you at work beyond salary and title?",
    "What do you consider your biggest failure, and what did it teach you?",
    "Tell me about a time you had to build trust with a new team quickly.",
    "How do you deal with stress when everything seems to go wrong at once?",
    "Describe a situation where you mentored or coached someone to improve.",
    "Tell me about a time you championed an unpopular idea that turned out to be right.",
    "Why should we hire you over other qualified candidates?",
    "What questions do you have for us about the role, team, or company?",
    "If you joined us, what would you focus on during your first 90 days?",
    "Describe a time you went above and beyond what was expected of you.",
    "How do you keep yourself accountable and track your own progress?",
    "Tell me about a time you inherited a mess and had to clean it up.",
    "As a {role}, what do you think are the three most important skills for this role?",
    "What is the proudest professional moment in your career so far?",
    "If I spoke with your former manager, what would they say is your biggest area for growth?",
    "Tell me about a time you turned a dissatisfied customer or stakeholder around.",
]

_PROJECT_EN = [
    "Walk me through your most significant project from business goal to final outcome.",
    "Which parts of that project did you personally design or build end to end?",
    "What was the hardest technical or organizational problem in that project, and how did you solve it?",
    "What trade-offs did you make in that project, and would you make the same ones again?",
    "How did you measure the success of the project? Were there concrete metrics?",
    "If you could go back and redesign one part of that project, what would you change?",
    "What was the most complex technical challenge you personally debugged in that project?",
    "How did your team make architectural decisions, and what role did you play in them?",
    "What external dependencies did the project rely on, and what failed when they broke?",
    "How did you keep scope under control when stakeholders kept adding requests?",
    "Tell me about a feature you cut or delayed. How did you decide it wasn't worth the cost?",
    "What was the performance bottleneck in that system, and how did you optimize it?",
    "How did you test and validate your work before releasing it to real users?",
    "What part of the codebase would you refactor first today, and why?",
    "How did you handle disagreements over technical direction inside the project team?",
    "What did you learn from that project that you still apply today?",
]

_SITUATIONAL_EN = [
    "Our production system goes down an hour before a major customer demo and you are on call. What do you do first?",
    "A stakeholder demands a large feature the day before release. How do you handle it?",
    "You inherit a critical codebase with no documentation and no original authors available. How do you start?",
    "Your teammate takes credit for your work in front of leadership. How do you handle it?",
    "Two managers give you contradictory urgent instructions. What do you do?",
    "You discover a serious bug after release, but customer usage looks unaffected. What is your next step?",
    "Your team is behind schedule and morale is low. As the most senior person on the task, what do you do?",
    "A customer insists on a feature that you believe hurts the product. How do you respond?",
    "A client asks for a brand-new feature to go live tonight, but QA has not tested it yet. How do you decide?",
    "During a requirements review, business and engineering strongly disagree and the meeting stalls. As a {role}, how do you unblock it?",
    "On launch day a core metric drops by 20% and leadership wants an explanation in 30 minutes. Walk me through your response.",
    "Your project budget is cut by 30% overnight but the deadline stays. What do you cut and what do you protect?",
    "A key teammate stops delivering and your project is due next week. How do you handle it?",
    "At an on-site acceptance review the client says publicly, 'This is not what we asked for.' How do you respond in the room?",
    "You just joined a new team whose tools and processes are chaotic. What do you do in your first two weeks?",
    "A major outage is happening and you still have no root cause after two hours. Keep digging alone or escalate? What exactly do you do?",
]

_TECHNICAL_EN = [
    "What is the difference between processes and threads, and when would you choose one over the other?",
    "What is a deadlock, what four conditions cause it, and how do you prevent it?",
    "Explain how TCP three-way handshake works and why connection teardown takes four steps.",
    "How does HTTPS protect data in transit, and what role do certificates play?",
    "What happens when you type a URL into a browser and press Enter?",
    "What is the difference between HTTP GET and POST beyond semantics?",
    "What is idempotency, and how do you design an API to be safely retryable?",
    "How do database indexes work internally, and why can too many indexes hurt write performance?",
    "Explain database isolation levels and the concurrency problems each one prevents.",
    "What causes slow SQL queries, and how do you use an execution plan to find the problem?",
    "Explain cache penetration, cache stampede and cache avalanche, and how to prevent each.",
    "How do you keep cache and database data consistent under concurrent writes?",
    "What problems do message queues solve, and what new failure modes do they introduce?",
    "How do you guarantee a message is processed exactly once (or effectively once) by consumers?",
    "Explain microservices versus monoliths. What concrete problems justify splitting a monolith?",
    "How do timeouts, retries, circuit breakers and rate limits work together in a distributed system?",
    "What is a distributed lock, and what goes wrong if you implement it naively with Redis?",
    "Explain CAP theorem with a practical example of when you would sacrifice consistency.",
    "What is the difference between horizontal and vertical scaling? What are the limits of each?",
    "Explain Docker containers versus virtual machines. What problem does Kubernetes solve?",
    "How do you decide what to write unit tests for, and what makes a unit test flaky?",
    "What makes a good REST API? Discuss versioning, error responses and backward compatibility.",
    "Explain authentication versus authorization, and compare session tokens with JWTs.",
    "What are SQL injection, XSS and CSRF, and how do you prevent them in application code?",
    "Explain encapsulation, inheritance and polymorphism with practical trade-offs of inheritance.",
    "Name two design patterns you have actually used in production and explain why they fit.",
    "What is time and space complexity, and how do you spot an accidental O(n^2) loop?",
    "How do hash maps handle collisions, and what causes hash map performance to degrade?",
    "Compare arrays and linked lists. When would you pick a tree or heap instead?",
    "What is the difference between depth-first and breadth-first search? Give examples.",
    "Explain recursion versus iteration, and what stack overflow risk recursion carries.",
    "Production CPU usage spikes to 100%. Walk me through how you diagnose it.",
    "A service runs out of memory after running fine for days. How do you investigate the leak?",
    "API latency jumps from 50ms to 2s with no error logs. How do you narrow down the cause?",
    "Explain QPS, latency percentiles (P50, P95, P99), throughput and saturation.",
    "What is observability, and how do logs, metrics and distributed tracing complement each other?",
    "How do you design for high availability? Discuss redundancy, failover and graceful degradation.",
    "Design a URL shortener like TinyURL. Walk through API, storage, scaling and collisions.",
    "Design a rate limiter for a public API. Compare token bucket and sliding window approaches.",
    "How would you design a notification system that avoids duplicate or lost messages?",
    "What is technical debt, and how do you decide when to pay it down versus ship features?",
    "How do you evaluate whether a new framework or technology is worth adopting?",
    "Explain the difference between refactoring and rewriting. When is rewriting justified?",
    "For a {role}, what core technical fundamentals do you think matter most on the job?",
]

# --- English: Public web classics (reverse-interview / classic public interview sets) ---
_ONLINE_EN = [
    ("Why is a manhole cover round, and what does a question like this test in an interview?", "https://github.com/0voice/interview_internal_reference"),
    ("Sell me this pen.", "https://github.com/0voice/interview_internal_reference"),
    ("What would your worst critic say about working with you?", "https://github.com/0voice/interview_internal_reference"),
    ("If you had to compare yourself to an animal or a piece of technology, what would you choose and why?", "https://github.com/0voice/interview_internal_reference"),
    ("Tell me something you believe that very few people agree with.", "https://github.com/0voice/interview_internal_reference"),
    ("What is the most interesting thing you have learned in the last year that is unrelated to work?", "https://github.com/0voice/interview_internal_reference"),
    ("If you were asked to do a task you think is unethical, how would you respond?", "https://github.com/0voice/interview_internal_reference"),
    ("How would you explain recursion to a five-year-old?", "https://github.com/0voice/interview_internal_reference"),
    ("Describe a time you changed your mind about a deeply held technical opinion.", "https://github.com/0voice/interview_internal_reference"),
    ("If you were given unlimited budget for a month, what problem would you solve first?", "https://github.com/0voice/interview_internal_reference"),
    ("How do you decide what NOT to build when everyone wants a different feature?", "https://github.com/0voice/interview_internal_reference"),
    ("Tell me about a time you received no feedback at all on a big piece of work. How did you evaluate yourself?", "https://github.com/0voice/interview_internal_reference"),
    ("What is the difference between being busy and being effective? Give an example from your work.", "https://github.com/0voice/interview_internal_reference"),
    ("If you could only ask one question of our CEO in a group interview, what would it be?", "https://github.com/0voice/interview_internal_reference"),
    ("Describe a situation where doing the right thing for the customer hurt short-term metrics.", "https://github.com/0voice/interview_internal_reference"),
    ("How many windows are there in your city? Walk me through how you would estimate it.", "https://github.com/0voice/interview_internal_reference"),
    ("How would you weigh a jet airplane without using a scale?", "https://github.com/0voice/interview_internal_reference"),
    ("Estimate how much data a video platform like YouTube stores and how many servers it needs.", "https://github.com/0voice/interview_internal_reference"),
    ("Design an elevator system for a 40-story office building. How do you minimize average wait time?", "https://github.com/0voice/interview_internal_reference"),
    ("Design a parking lot management system. What classes, states and edge cases would you model?", "https://github.com/0voice/interview_internal_reference"),
    ("Design a vending machine with state transitions for coin insertion, selection, dispense and refund.", "https://github.com/0voice/interview_internal_reference"),
    ("Design an LRU cache. What data structures give you O(1) get and put?", "https://github.com/0voice/interview_internal_reference"),
    ("Design a typeahead / autocomplete service that handles millions of queries per day.", "https://github.com/0voice/interview_internal_reference"),
    ("Design a leaderboard for a multiplayer game with millions of concurrent players.", "https://github.com/0voice/interview_internal_reference"),
    ("Design a rate-limited job scheduler that executes tasks at specified times.", "https://github.com/0voice/interview_internal_reference"),
    ("Design a file storage system like Dropbox. How do you sync changes without re-uploading whole files?", "https://github.com/0voice/interview_internal_reference"),
    ("Design a distributed ID generator that never produces duplicates across data centers.", "https://github.com/0voice/interview_internal_reference"),
    ("Design a live comments feed for a viral livestream with a million viewers.", "https://github.com/0voice/interview_internal_reference"),
    ("What is the difference between `==` and `.equals()` in Java, or value equality vs reference equality in your main language?", "https://github.com/0voice/interview_internal_reference"),
    ("Why does concurrency code behave differently every time you run it, and how do you test race conditions?", "https://github.com/0voice/interview_internal_reference"),
    ("What is a memory leak in a garbage-collected language? How can objects still be retained?", "https://github.com/0voice/interview_internal_reference"),
    ("Explain garbage collection roots and reachability in simple terms.", "https://github.com/0voice/interview_internal_reference"),
    ("What is copy-on-write, and where is it used to save memory?", "https://github.com/0voice/interview_internal_reference"),
    ("Why do we need database indexes on foreign keys? What happens to deletes on the parent table without them?", "https://github.com/0voice/interview_internal_reference"),
    ("When would you denormalize a relational database schema on purpose?", "https://github.com/0voice/interview_internal_reference"),
    ("What is write-ahead logging (WAL) and why does it make databases fast and durable?", "https://github.com/0voice/interview_internal_reference"),
    ("What is the difference between TCP and UDP, and when is UDP the right choice?", "https://github.com/0voice/interview_internal_reference"),
    ("What is a SYN flood attack and how do servers mitigate it?", "https://github.com/0voice/interview_internal_reference"),
    ("Why can a system have high throughput but terrible latency at the same time?", "https://github.com/0voice/interview_internal_reference"),
    ("What is backpressure, and what happens to a streaming pipeline without it?", "https://github.com/0voice/interview_internal_reference"),
    ("Explain eventual consistency and give a real product feature where it is fine.", "https://github.com/0voice/interview_internal_reference"),
    ("What is a split-brain problem in a distributed cluster, and how does quorum prevent it?", "https://github.com/0voice/interview_internal_reference"),
    ("What are feature flags and how do they let you decouple deployment from release?", "https://github.com/0voice/interview_internal_reference"),
]

# ---------------------------------------------------------------------------
# 2. Live online pool: public interview repositories fetched in the background
#    (short timeouts, disk-cached, never blocks a user request)
# ---------------------------------------------------------------------------

_WEB_SOURCES = [
    ("https://cdn.jsdelivr.net/gh/sudheerj/javascript-interview-questions@master/README.md", "technical"),
    ("https://cdn.jsdelivr.net/gh/sudheerj/reactjs-interview-questions@master/README.md", "technical"),
    ("https://cdn.jsdelivr.net/gh/jwasham/coding-interview-university@master/README.md", "technical"),
    ("https://fastly.jsdelivr.net/gh/sudheerj/javascript-interview-questions@master/README.md", "technical"),
]

_CACHE_FILE = Path(__file__).resolve().parents[2] / "data" / "online_questions_cache.json"
_ONLINE_LOCK = threading.Lock()
_ONLINE_REFRESH_STARTED = False
_ONLINE_LAST_FETCH = 0.0
_MEM_ONLINE_CACHE: list[dict] | None = None
_WEB_POOL_MAX_AGE_S = 12 * 3600
_SKIP_SEEN: list[str] = []

_JUNK_PATTERNS = re.compile(
    r"below|following|output of|this code|this snippet|this function|this program|given code|"
    r"click|http|\[|\]|#|\*|!\(|^what is this\?$|^why\?$|^how\?$|question \d",
    re.IGNORECASE,
)


def _clean_web_question(raw: str) -> str:
    q = (raw or "").strip()
    # Strip leading Markdown heading markers, bold markers, numbering and bracketed link wrappers
    q = re.sub(r"^#{1,6}\s*", "", q)
    q = re.sub(r"^\*{1,2}\s*|\s*\*{1,2}$", "", q)
    q = re.sub(r"^\d+[.)、]\s*", "", q)
    q = q.replace("`", "").replace("**", "").replace("#", "").strip()
    return q


def _parse_web_markdown(markdown: str, default_category: str, origin: str) -> list[dict]:
    out: list[dict] = []
    # Match heading / bold-question blocks anchored at start of line; allow trailing question mark
    # inside the line rather than requiring strict end-of-line so Markdown closing tags don't leak.
    patterns = [
        r"^#{2,5}\s*(?:\d+[.)]?\s*)?([^\n]{10,170}?[?？])\s*#*\s*$",
        r"^\*{2}\s*(?:\d+[.)]\s*)?([^*\n]{10,170}?[?？])\*{2}\s*$",
        r"^[-*]\s+([^*\n\[\]]{12,170}?[?？])(?:\s|$)",
    ]
    seen_local = set()
    for pat in patterns:
        for m in re.finditer(pat, markdown, re.M):
            q = _clean_web_question(m.group(1))
            key = normalize_text(q)
            if len(q) < 16 or len(q) > 180 or key in seen_local or _JUNK_PATTERNS.search(q):
                continue
            seen_local.add(key)
            out.append(_q(q, default_category, "mid") | {"source": "online", "origin_url": origin})
    return out


def _load_disk_online_cache() -> list[dict]:
    global _MEM_ONLINE_CACHE
    if _MEM_ONLINE_CACHE is not None:
        return _MEM_ONLINE_CACHE
    items: list[dict] = []
    try:
        if _CACHE_FILE.exists():
            data = json.loads(_CACHE_FILE.read_text(encoding="utf-8"))
            if isinstance(data, list):
                items = [x for x in data if isinstance(x, dict) and x.get("text")]
    except Exception as exc:  # noqa: BLE001
        logger.warning("[bank] failed to read online cache: %s", exc)
    _MEM_ONLINE_CACHE = items
    return items


def _save_disk_online_cache(items: list[dict]) -> None:
    global _MEM_ONLINE_CACHE
    _MEM_ONLINE_CACHE = items
    try:
        _CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = _CACHE_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(items[:2000], ensure_ascii=False), encoding="utf-8")
        tmp.replace(_CACHE_FILE)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[bank] failed to save online cache: %s", exc)


def _refresh_online_pool_sync(force: bool = False) -> None:
    global _ONLINE_LAST_FETCH
    # Serialize only the check; network IO runs outside the shared mutex so skipping is never delayed.
    now = time.time()
    if not force and (now - _ONLINE_LAST_FETCH) < _WEB_POOL_MAX_AGE_S:
        return
    _ONLINE_LAST_FETCH = now
    import requests  # noqa: PLC0415 - lazy, only in background thread

    existing = list(_load_disk_online_cache())
    known = {normalize_text(x["text"]) for x in existing}
    added = 0
    for url, cat in _WEB_SOURCES:
        try:
            resp = requests.get(
                url,
                timeout=3.0,
                allow_redirects=True,
                headers={"User-Agent": "ai-interview-coach-question-pool/1.0"},
            )
            if resp.status_code != 200:
                continue
            parsed = _parse_web_markdown(resp.text, cat, url)
            for item in parsed:
                k = normalize_text(item["text"])
                if k and k not in known:
                    known.add(k)
                    existing.append(item)
                    added += 1
        except Exception as exc:  # noqa: BLE001 - offline is normal
            logger.debug("[bank] online source %s unavailable: %s", url, exc)
            continue
    if added or existing:
        _save_disk_online_cache(existing)
    logger.info("[bank] online pool refresh complete: %d cached items (+%d new)", len(existing), added)


def schedule_online_refresh() -> None:
    global _ONLINE_REFRESH_STARTED
    with _ONLINE_LOCK:
        if _ONLINE_REFRESH_STARTED:
            return
        _ONLINE_REFRESH_STARTED = True
    t = threading.Thread(target=_refresh_online_pool_sync, name="drill-online-pool-refresh", daemon=True)
    t.start()


# ---------------------------------------------------------------------------
# 3. Selection helpers (strict de-duplication, instant)
# ---------------------------------------------------------------------------

_ROLE_SAFE_RE = re.compile(r"[^\w一-鿿\s/+-]")


def safe_role(role: str | None) -> str:
    cleaned = _ROLE_SAFE_RE.sub(" ", (role or "").strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return (cleaned or "目标岗位")[:40]


def safe_role_en(role: str | None) -> str:
    cleaned = _ROLE_SAFE_RE.sub(" ", (role or "").strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return (cleaned or "this")[:40]


def normalize_text(text: str) -> str:
    return re.sub(r"[\s，。！？、,.!?;:：；'\"`()（）\[\]【】—\-]+", "", (text or "").lower())


def is_zh(language: str | None) -> bool:
    return str(language or "en").lower().startswith("zh")


def _materialize(item: dict | tuple, role: str, lang: str) -> dict:
    if isinstance(item, tuple):
        if len(item) == 2:
            text, category = item
            difficulty = "mid"
        else:
            text, category, difficulty = item
        origin = None
    else:
        text = item["text"]
        category = item.get("category", "behavioral")
        difficulty = item.get("difficulty", "mid")
        origin = item.get("origin_url")
    r = safe_role(role) if lang == "zh" else safe_role_en(role)
    if lang != "zh" and "{role}" in text and r == "this":
        r = "this"
    if lang != "zh" and re.search(r"[\u4e00-\u9fff]", r):
        r = "engineer"
    return {
        "text": text.replace("{role}", r),
        "category": category,
        "difficulty": difficulty,
        "grounded": False,
        "has_resume": False,
        **({"origin_url": origin} if origin else {}),
    }


def _base_pool(interview_type: str, zh: bool) -> list[tuple[str, str, str]]:
    it = (interview_type or "").strip().lower()
    proj = _PROJECT_ZH if zh else _PROJECT_EN
    beh = _BEHAVIORAL_ZH if zh else _BEHAVIORAL_EN
    sit = _SITUATIONAL_ZH if zh else _SITUATIONAL_EN
    if it == "technical":
        tech = _TECHNICAL_ZH if zh else _TECHNICAL_EN
        # Technical interviews mix domain fundamentals, project deep-dives and behavioral follow-ups.
        return (
            [(t, "technical", "mid") for t in tech]
            + [(t, "project", "mid") for t in proj]
            + [(t, "situational", "mid") for t in sit]
            + [(t, "behavioral", "mid") for t in beh[:80]]
        )
    return (
        [(t, "behavioral", "mid") for t in beh]
        + [(t, "project", "mid") for t in proj]
        + [(t, "situational", "mid") for t in sit]
    )


def _dedup_materialized(items: list[dict], seen: set[str]) -> list[dict]:
    out: list[dict] = []
    for it in items:
        k = normalize_text(it["text"])
        if k and k not in seen:
            seen.add(k)
            out.append(it)
    return out


def _general_pool(interview_type: str, role: str, zh: bool, source_filter: str | None = None) -> list[dict]:
    """Build the full deduplicated pool for an interview type/language, tagged by source."""
    items: list[dict] = []
    if source_filter in (None, "bank"):
        for raw in _base_pool(interview_type, zh):
            m = _materialize(raw, role, "zh" if zh else "en")
            m["source"] = "bank"
            items.append(m)
    if source_filter in (None, "online"):
        online_seed = [x for x in (_ONLINE_ZH if zh else _ONLINE_EN)]
        for t, url in online_seed:
            m = _materialize((t, "behavioral" if not is_tech_text(t) else "technical", "mid"), role, "zh" if zh else "en")
            m["source"] = "online"
            m["origin_url"] = url
            items.append(m)
        # Disk-cached questions fetched from public interview repositories
        for x in _load_disk_online_cache():
            if zh and not is_chinese_text(x["text"]):
                continue
            if not zh and is_chinese_text(x["text"]):
                continue
            m = dict(x)
            m["source"] = "online"
            items.append(m)
    return _dedup_materialized(items, set())


def is_chinese_text(text: str) -> bool:
    return bool(re.search(r"[一-鿿]", text or ""))


def is_tech_text(text: str) -> bool:
    return bool(re.search(r"SQL|Redis|TCP|HashMap|红黑树|索引|进程|线程|HTTP|Kubernetes|MVCC|Raft|缓存|限流|哈希", text or ""))


def to_drill_difficulty(d: str) -> str:
    s = (d or "medium").lower()
    if s in ("easy", "junior"):
        return "easy"
    if s in ("hard", "senior"):
        return "hard"
    return "medium"


def _format_result(item: dict) -> dict:
    return {
        "text": item["text"],
        "category": item.get("category") or "behavioral",
        "difficulty": to_drill_difficulty(item.get("difficulty")),
        "source": item.get("source") or "bank",
        "grounded": False,
        "has_resume": False,
        **({"origin_url": item["origin_url"]} if item.get("origin_url") else {}),
    }


def pick_general_question(
    *,
    interview_type: str = "behavioral",
    role: str = "",
    asked: list[str] | None = None,
    language: str = "zh",
    prefer_online: bool = False,
    category: str | None = None,
    avoid_recent: list[str] | None = None,
) -> dict:
    """Pick an unasked general question instantly from local + online pools.

    ``prefer_online=True`` (used by Skip) prefers web-sourced classic & live-fetched questions
    and falls back to the large built-in high-frequency bank only when they run out.
    ``category`` (e.g. 'situational', 'technical', 'behavioral') biases selection toward that
    question type for variety, and ``avoid_recent`` keeps the last couple of questions' texts
    out of the running. Never returns an item in ``asked`` unless the pool is exhausted.
    """
    zh = is_zh(language)
    asked = asked or []
    seen = {normalize_text(a) for a in asked if a and a.strip()}
    recent_seen = seen | {normalize_text(a) for a in (avoid_recent or []) if a}
    want_cat = (category or "").strip().lower() or None

    # Kick off non-blocking background fetch of public interview questions
    try:
        schedule_online_refresh()
    except Exception:  # noqa: BLE001
        pass

    pool_all = _general_pool(interview_type, role, zh, None)
    if want_cat:
        cat_pool = [x for x in pool_all if str(x.get("category", "")).lower() == want_cat]
        if not cat_pool and want_cat == "situational":
            sit_raw = _SITUATIONAL_ZH if zh else _SITUATIONAL_EN
            cat_pool = [
                {**_materialize((t, "situational", "mid"), role, "zh" if zh else "en"), "source": "bank"}
                for t in sit_raw
            ]
        fresh_cat = [
            x for x in cat_pool
            if normalize_text(x["text"]) not in seen and normalize_text(x["text"]) not in recent_seen
        ] or [x for x in cat_pool if normalize_text(x["text"]) not in seen]
        if fresh_cat:
            chosen = random.choice(fresh_cat)
            _remember_skip(chosen["text"])
            return _format_result(chosen)

    if prefer_online:
        pool_online = _general_pool(interview_type, role, zh, "online")
        fresh_online = [x for x in pool_online if normalize_text(x["text"]) not in seen]
        if fresh_online:
            chosen = random.choice(fresh_online)
            _remember_skip(chosen["text"])
            return _format_result(chosen)

    fresh = [x for x in pool_all if normalize_text(x["text"]) not in seen]
    if fresh:
        chosen = random.choice(fresh)
    else:
        # Pool exhausted: still never return one of the last few asked items
        recent = {normalize_text(a) for a in asked[-30:] if a}
        fallback = [x for x in pool_all if normalize_text(x["text"]) not in recent]
        chosen = random.choice(fallback or pool_all)

    _remember_skip(chosen["text"])
    return _format_result(chosen)


def next_rotation_category(asked_categories: list[str] | None = None) -> str:
    """Rotate across question types (project, technical, behavioral, situational) so every run
    mixes types evenly, including scenario-simulation questions."""
    order = ["project", "technical", "behavioral", "situational"]
    seq = [c for c in (asked_categories or [])[-8:] if c in order]
    if not seq:
        return order[0]
    last_idx = order.index(seq[-1])
    # Start from the next slot in rotation, preferring one least frequent in recent history.
    counts = {c: seq.count(c) for c in order}
    candidates = [order[(last_idx + step) % 4] for step in range(1, 5)]
    return min(candidates, key=lambda c: (counts[c], candidates.index(c)))


def _remember_skip(text: str) -> None:
    with _ONLINE_LOCK:
        _SKIP_SEEN.append(text)
        del _SKIP_SEEN[:-500]


def interview_fallback_bank(kind: str | None, role: str | None, language: str = "en") -> list[tuple[str, str, str]]:
    """Expanded offline fallback bank for formal interviews (tuple format)."""
    zh = is_zh(language)
    k = (kind or "general").strip().lower()
    if k == "technical":
        raw = _TECHNICAL_ZH if zh else _TECHNICAL_EN
        proj = _PROJECT_ZH if zh else _PROJECT_EN
        sit = _SITUATIONAL_ZH if zh else _SITUATIONAL_EN
        pool = [
            _materialize((t, "technical", "mid"), role, "zh" if zh else "en") for t in raw
        ] + [
            _materialize((t, "project", "mid"), role, "zh" if zh else "en") for t in proj[:25]
        ] + [
            _materialize((t, "situational", "mid"), role, "zh" if zh else "en") for t in sit
        ] + [
            _materialize((t, "behavioral", "mid"), role, "zh" if zh else "en") for t in (_BEHAVIORAL_ZH if zh else _BEHAVIORAL_EN)[:30]
        ]
    else:
        beh = _BEHAVIORAL_ZH if zh else _BEHAVIORAL_EN
        proj = _PROJECT_ZH if zh else _PROJECT_EN
        sit = _SITUATIONAL_ZH if zh else _SITUATIONAL_EN
        pool = [
            _materialize((t, "behavioral", "mid"), role, "zh" if zh else "en") for t in beh
        ] + [
            _materialize((t, "project", "mid"), role, "zh" if zh else "en") for t in proj[:25]
        ] + [
            _materialize((t, "situational", "mid"), role, "zh" if zh else "en") for t in sit
        ] + [
            _materialize((t, "technical", "mid"), role, "zh" if zh else "en") for t in (_TECHNICAL_ZH if zh else _TECHNICAL_EN)[:30]
        ]
    seen = set()
    out: list[tuple[str, str, str]] = []
    for m in pool:
        key = normalize_text(m["text"])
        if key and key not in seen:
            seen.add(key)
            out.append((m["text"], m["category"], m["difficulty"]))
    return out


_SOFTWARE_MARKERS = (
    "代码", "死锁", "进程", "线程", "sql", "注入", "xss", "csrf", "缓存", "数据库", "网关", "redis",
    "kafka", "mysql", "微服务", "jvm", "git", "tcp", "http", "url", "浏览器", "接口", "api", "restful",
    "jwt", "oauth", "索引", "b+ 树", "事务", "acid", "消息队列", "分布式锁", "cap 理论", "base 理论",
    "负载均衡", "docker", "kubernetes", "容器", "单元测试", "面向对象", "solid", "设计模式", "哈希",
    "数组", "链表", "栈和队列", "深度优先", "广度优先", "动态规划", "时间复杂度", "cpu", "内存泄漏",
    "高并发", "熔断", "限流", "幂等", "rebase", "merge", "code", "deadlock", "microservice", "thread",
    "process", "database", "cache", "sql", "backend", "frontend", "java", "python", "javascript", "typescript",
    "server", "latency p99", "qps", "并发", "编程", "开发环境", "算法题", "排序算法",
)


def _is_software_specific(text: str) -> bool:
    low = (text or "").lower()
    return any(m in low for m in _SOFTWARE_MARKERS)


_NON_SOFTWARE_TECH_ZH = [
    "请讲一个你在专业领域内解决过的最棘手的技术难题：当时的约束条件是什么，你用了什么方法定位并解决？",
    "在你所在行业做一次关键技术方案选型时，你通常会对比哪些指标（成本、可靠性、周期、风险）？请举例说明。",
    "如果让你给一个完全没有专业背景的同事解释你核心工作里最关键的一个技术原理，你会怎么讲？",
    "行业里经常出现的一个质量或安全隐患是什么？你在实际工作中是怎么提前预防和发现它的？",
    "当现场实际工况和设计图纸/理论参数对不上时，你一般会按什么步骤排查和验证？",
    "请讲一次你通过改进工艺流程、测试方法或工作标准，把质量或效率提升了一个台阶的经历。",
    "在你做过的项目中，哪些指标最能说明方案真正有效？这些数据你是怎么采集和验证的？",
    "新技术/新工具在你这个行业里不断出现，你最近主动学习并落地过哪一项？效果如何？",
]
_NON_SOFTWARE_TECH_EN = [
    "Describe the toughest technical problem you have solved in your field: what constraints did you face and how did you solve it?",
    "When choosing between two technical approaches in your industry, which criteria matter most (cost, reliability, timeline, risk)? Give an example.",
    "Explain one core technical principle from your daily work to someone with no technical background.",
    "What is a common quality or safety hazard in your industry, and how do you prevent or detect it early?",
    "When real-world conditions on site do not match the design specifications, what steps do you take to troubleshoot and verify?",
    "Tell me about a time you improved a process, test method or standard that measurably raised quality or efficiency.",
    "Which metrics best prove that a solution in your field actually works, and how do you collect and verify them?",
    "Tell me about a new tool or method in your field that you recently learned and applied, and what result it produced.",
]

def _role_is_software(role: str | None, interview_type: str | None = None) -> bool:
    r = (role or "").lower()
    if interview_type and str(interview_type).lower() == "technical" and not r:
        return True
    if re.search(r"电气|电力|机械|土木|化工|硬件|结构|材料|财务|会计|市场|运营|销售|产品|人力|行政|医生|护理|教师|设计(?!算法)|plc|继电", r):
        return False
    return bool(re.search(r"软件|后端|前端|开发|工程师|算法|数据|java|python|go|c\+\+|程序员|测试|运维|security|software|developer|backend|engineer|fullstack", r))


def balanced_general_bank(
    kind: str | None,
    role: str | None,
    language: str = "en",
    count: int = 9,
) -> list[dict]:
    """Randomised general interview set mixing behavioral, technical, project & situational.

    Filters out self-introduction duplicates ("请做自我介绍" - question 1 already asks that),
    resume-only phrasing when there is no resume ("你简历上的项目"), and software-only trivia
    for clearly non-software roles.
    """
    k = (kind or "general").strip().lower()
    zh = is_zh(language)
    lang = "zh" if zh else "en"
    if k == "technical":
        pattern = ["technical", "project", "technical", "situational", "behavioral", "technical", "project", "situational", "behavioral"]
    elif k == "behavioral":
        pattern = ["behavioral", "project", "situational", "behavioral", "project", "situational", "behavioral", "technical", "project"]
    else:
        pattern = ["behavioral", "technical", "project", "situational", "behavioral", "technical", "project", "situational", "behavioral"]
    pattern = (pattern * ((count // len(pattern)) + 2))[:count]

    is_software_role = _role_is_software(role, kind)

    def _clean_text(text: str) -> bool:
        t = text or ""
        if not t:
            return False
        # Q1 is always the self-introduction: never repeat it as Q2
        if re.search(r"自我介绍|介绍一下你自己|做个自我介绍|introduce yourself|tell me about yourself", t, re.I):
            return False
        # No resume in this path: avoid "你的简历/你简历上" phrasing
        if re.search(r"简历", t):
            return False
        if not is_software_role and _is_software_specific(t):
            return False
        return True

    buckets: dict[str, list[dict]] = {}
    seen_all: set[str] = set()
    if not is_software_role:
        # Replace software-flavoured technical bucket with role-appropriate engineering ones
        buckets["technical"] = []
        if re.search(r"电气|电力|配电|电工", (role or "")):
            # Import lazily is not needed here; use electrical engineering questions directly
            elec_zh = [
                "你会如何选型和计算电机驱动系统的主要部件？依据哪些计算和标准？",
                "现场一台电机间歇性跳闸，你如何判断问题出在驱动器、电机、供电还是保护定值？",
                "在工业现场，你如何评估并治理谐波、电压不平衡等电能质量问题？",
                "在首次送电之前，你如何验证控制柜或 PLC 程序？",
                "请描述你会如何调试一台变频器，并证明整套装置可以安全交付。",
                "请介绍一个你负责过的电气设计或调试项目，当时的负荷、保护和安全约束是什么？",
            ]
            elec_en = [
                "How do you size and select the main components of a motor drive system, and on what calculations or standards?",
                "A motor on site trips intermittently. How do you tell whether the drive, the motor, the supply or the protection settings are at fault?",
                "How do you assess and mitigate harmonics and voltage imbalance on an industrial site?",
                "How do you verify a control cabinet or PLC program before first energisation?",
                "Walk me through commissioning a variable frequency drive and proving the installation is safe to hand over.",
            ]
            src = (elec_zh if zh else elec_en) + (_NON_SOFTWARE_TECH_ZH if zh else _NON_SOFTWARE_TECH_EN)
            buckets["technical"] = [{"text": t, "category": "technical", "difficulty": "mid"} for t in src]
        else:
            buckets["technical"] = [
                {"text": t, "category": "technical", "difficulty": "mid"}
                for t in (_NON_SOFTWARE_TECH_ZH if zh else _NON_SOFTWARE_TECH_EN)
            ]
    for cat in ("behavioral", "project"):
        buckets[cat] = [x for x in buckets.get(cat, []) if not (not is_software_role and _is_software_specific(x["text"]))]

    for t, cat, diff in interview_fallback_bank(kind, role, language):
        if t in seen_all:
            continue
        seen_all.add(t)
        buckets.setdefault(cat, []).append({"text": t, "category": cat, "difficulty": diff})

    # Supplement with fresh random draws from the large general pool for diversity
    for cat in ("behavioral", "technical", "situational", "project"):
        for _ in range(25):
            q = pick_general_question(
                interview_type=k or "behavioral",
                role=role or "",
                asked=list(seen_all)[:80],
                language=lang,
                prefer_online=False,
                category=cat,
            )
            txt = q.get("text", "")
            if txt and txt not in seen_all:
                seen_all.add(txt)
                buckets.setdefault(cat, []).append({"text": txt, "category": cat, "difficulty": q.get("difficulty", "mid")})

    out: list[dict] = []
    used: set[str] = set()
    for cat in pattern:
        pool_cat = [x for x in buckets.get(cat, []) if x["text"] not in used and _clean_text(x["text"])]
        if not pool_cat:
            pool_cat = [x for group in buckets.values() for x in group if x["text"] not in used and _clean_text(x["text"])]
        if pool_cat:
            chosen = random.choice(pool_cat)
            used.add(chosen["text"])
            out.append(dict(chosen))
    return out[:count]
